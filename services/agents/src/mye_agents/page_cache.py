"""On-disk cache of fetched pages: `<root>/<sha256(normalised url)>.txt.gz`.

The raw URL never appears in a path. Pages over `max_bytes_per_page` (UTF-8 bytes) are truncated
at that limit (cut on a character boundary), so a huge page still caches its useful head.
Entries expire after `ttl_s` (7 days, by file mtime for plain text and by the stored fetch time for pages).
`put_page`/`get_page` store a small JSON document (final URL, fetch time, content type, title, text) so a
cache hit can be re-validated by the fetcher.
"""

from __future__ import annotations

import asyncio
import contextlib
import gzip
import hashlib
import json
import os
import tempfile
import time
from collections.abc import Callable
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

_DEFAULT_PORTS = {"http": 80, "https": 443}
DEFAULT_TTL_S = 7 * 24 * 3600
MAX_CACHE_FILES = 2000
MAX_CACHE_BYTES = 200 * 1024 * 1024
_SWEEP_SCAN_LIMIT = 20_000  # directory entries examined per sweep: bounds the work on a huge directory
_STALE_PART_S = 3600


def _repo_root() -> Path:
    for p in Path(__file__).resolve().parents:
        if (p / "pyproject.toml").exists() and (p / "services").is_dir():
            return p
    return Path.cwd()


def normalise_url(url: str) -> str:
    """Lowercase scheme/host, drop default port and fragment, keep path and query."""
    parts = urlsplit(url.strip())
    host = (parts.hostname or "").lower()
    if parts.port and parts.port != _DEFAULT_PORTS.get(parts.scheme.lower()):
        host = f"{host}:{parts.port}"
    return urlunsplit((parts.scheme.lower(), host, parts.path or "/", parts.query, ""))


class PageCache:
    def __init__(self, root: Path | None = None, max_bytes_per_page: int = 2_000_000, *,
                 ttl_s: float = DEFAULT_TTL_S, clock: Callable[[], float] = time.time) -> None:
        self.ttl_s = ttl_s
        self._clock = clock
        self.root = root if root is not None else _repo_root() / ".mye-local" / "sources"
        self.max_bytes_per_page = max_bytes_per_page

    def _ensure_root(self) -> None:
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        if self.root.stat().st_mode & 0o077:
            # nosemgrep: python.lang.security.audit.insecure-file-permissions.insecure-file-permissions -- 0o700 is owner-only (tightening), not permissive  # noqa: E501
            os.chmod(self.root, 0o700)

    def sweep(self, *, max_files: int = MAX_CACHE_FILES, max_bytes: int = MAX_CACHE_BYTES) -> int:
        """Startup housekeeping: delete expired entries and abandoned temp files, then evict oldest first
        until at most `max_files` files
        and `max_bytes` bytes remain. Bounded scan; returns the count deleted."""
        now = self._clock()
        keep: list[tuple[float, int, Path]] = []
        removed = 0
        try:
            it = os.scandir(self.root)
        except OSError:
            return 0
        with it:
            for n, entry in enumerate(it):
                if n >= _SWEEP_SCAN_LIMIT:
                    break
                try:
                    if not entry.is_file(follow_symlinks=False):
                        continue
                    st = entry.stat(follow_symlinks=False)
                except OSError:
                    continue
                part = entry.name.startswith(".tmp-")
                if not part and not entry.name.endswith(".txt.gz"):
                    continue
                age = now - st.st_mtime
                if age > (_STALE_PART_S if part else self.ttl_s):
                    removed += self._unlink(entry.path)
                elif not part:
                    keep.append((st.st_mtime, st.st_size, Path(entry.path)))
        keep.sort(key=lambda t: t[0])  # oldest first
        total = sum(sz for _, sz, _ in keep)
        count = len(keep)
        for _mtime, size, path in keep:
            if count <= max_files and total <= max_bytes:
                break
            removed += self._unlink(str(path))
            count -= 1
            total -= size
        return removed

    @staticmethod
    def _unlink(path: str) -> int:
        try:
            os.unlink(path)
        except OSError:
            return 0
        return 1

    async def asweep(self, **kw: int) -> int:
        return await asyncio.to_thread(lambda: self.sweep(**kw))

    def key(self, url: str) -> str:
        return hashlib.sha256(normalise_url(url).encode()).hexdigest()

    def _path(self, key: str) -> Path:
        return self.root / f"{key}.txt.gz"

    def get(self, url: str) -> str | None:
        try:
            path = self._path(self.key(url))
            if self._clock() - path.stat().st_mtime > self.ttl_s:
                return None
            with gzip.open(path, "rb") as f:
                data = f.read(self.max_bytes_per_page + 1)
            if len(data) > self.max_bytes_per_page:
                return None
            return data.decode("utf-8")
        except (OSError, EOFError, UnicodeDecodeError, gzip.BadGzipFile):
            return None

    def put(self, url: str, text: str) -> str:
        key = self.key(url)
        data = text.encode("utf-8")[: self.max_bytes_per_page]
        data = data.decode("utf-8", errors="ignore").encode("utf-8")
        self._ensure_root()
        fd, tmp = tempfile.mkstemp(dir=self.root, prefix=".tmp-", suffix=".part")
        try:
            with os.fdopen(fd, "wb") as raw, gzip.GzipFile(fileobj=raw, mode="wb", mtime=0) as gz:
                gz.write(data)
            os.chmod(tmp, 0o600)
            os.replace(tmp, self._path(key))
        except BaseException:
            with contextlib.suppress(OSError):
                os.unlink(tmp)
            raise
        return key

    def put_page(self, url: str, *, final_url: str, content_type: str, title: str, text: str,
                 truncated: bool = False) -> str:
        """Store a fetched page with its provenance; text is cut (on a character boundary) to fit the cap."""
        doc = {"v": 1, "url": url, "final_url": final_url, "fetched_at": self._clock(),
               "content_type": content_type, "title": title, "truncated": truncated, "text": text}
        raw = json.dumps(doc, ensure_ascii=False)
        excess = len(raw.encode("utf-8")) - self.max_bytes_per_page
        if excess > 0:
            keep = max(0, len(text.encode("utf-8")) - excess - 64)
            doc["text"] = text.encode("utf-8")[:keep].decode("utf-8", errors="ignore")
            doc["truncated"] = True
            raw = json.dumps(doc, ensure_ascii=False)
        return self.put(url, raw)

    def get_page(self, url: str) -> dict[str, object] | None:
        """The stored page document, or None when missing, corrupt, from an old layout or expired."""
        raw = self.get(url)
        if raw is None:
            return None
        try:
            doc = json.loads(raw)
            if not isinstance(doc, dict) or doc.get("v") != 1:
                return None
            if self._clock() - float(doc["fetched_at"]) > self.ttl_s:
                return None
            for k in ("final_url", "content_type", "title", "text"):
                if not isinstance(doc[k], str):
                    return None
        except (ValueError, KeyError, TypeError):
            return None
        return doc

    async def aget_page(self, url: str) -> dict[str, object] | None:
        return await asyncio.to_thread(self.get_page, url)

    async def aput_page(self, url: str, **kw: object) -> str:
        return await asyncio.to_thread(lambda: self.put_page(url, **kw))  # type: ignore[arg-type]

    async def aget(self, url: str) -> str | None:
        return await asyncio.to_thread(self.get, url)

    async def aput(self, url: str, text: str) -> str:
        return await asyncio.to_thread(self.put, url, text)
