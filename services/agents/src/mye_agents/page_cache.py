"""On-disk cache of fetched pages: `<root>/<sha256(normalised url)>.txt.gz`.

The raw URL never appears in a path. Pages over `max_bytes_per_page` (UTF-8 bytes) are truncated
at that limit (cut on a character boundary), so a huge page still caches its useful head.
Not wired into fetch_source yet (phase 3).
"""

from __future__ import annotations

import asyncio
import contextlib
import gzip
import hashlib
import os
import tempfile
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

_DEFAULT_PORTS = {"http": 80, "https": 443}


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
    def __init__(self, root: Path | None = None, max_bytes_per_page: int = 2_000_000) -> None:
        self.root = root if root is not None else _repo_root() / ".mye-local" / "sources"
        self.max_bytes_per_page = max_bytes_per_page

    def _ensure_root(self) -> None:
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        if self.root.stat().st_mode & 0o077:
            # nosemgrep: python.lang.security.audit.insecure-file-permissions.insecure-file-permissions -- 0o700 is owner-only (tightening), not permissive  # noqa: E501
            os.chmod(self.root, 0o700)

    def key(self, url: str) -> str:
        return hashlib.sha256(normalise_url(url).encode()).hexdigest()

    def _path(self, key: str) -> Path:
        return self.root / f"{key}.txt.gz"

    def get(self, url: str) -> str | None:
        try:
            with gzip.open(self._path(self.key(url)), "rb") as f:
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

    async def aget(self, url: str) -> str | None:
        return await asyncio.to_thread(self.get, url)

    async def aput(self, url: str, text: str) -> str:
        return await asyncio.to_thread(self.put, url, text)
