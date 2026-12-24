"""SSRF-safe, polite page fetcher.

SSRF / DNS pinning: for every hop (the first request and each redirect, handled manually, max 5) we
resolve the host ourselves, refuse the hop if ANY resolved address is not globally routable (private,
loopback, link-local, multicast, reserved, unspecified, CGNAT, NAT64, and IPv4-mapped / 6to4 / Teredo
forms embedding such an IPv4), then send the request to the vetted IP literal with the original `Host`
header and the `sni_hostname` request extension. httpx/httpcore never resolves the name again, so DNS
rebinding between check and connect cannot change the destination, while TLS still validates the
certificate against the original hostname (SNI + hostname verification use `sni_hostname`).

Hardening: `Accept-Encoding: identity` is sent and any response with a content-encoding is refused, so
no decoder ever inflates bytes past the cap (decompression bombs); the body is read raw, counted, and cut at
`max_bytes`. The default client is private to the fetcher (`trust_env=False`: no proxy env capture; no
keepalive and `Connection: close`: a connection validated for one host name is never reused for another
that shares the IP). Hosts are IDNA-encoded for resolution, `Host` and SNI. Only ports 80 and 443 are
fetched (any scheme); anything else is refused like a blocked host. HTML parsing runs in a worker thread
on at most `_MAX_HTML_CHARS` characters. Failures to resolve and policy blocks return one uniform message
(`errors.UNREACHABLE`) so a prompt-injected model cannot probe internal names.

Text: the extracted readable text is capped at `max_text_chars` (default 60k). The same capped text is
returned and cached, so `cite` (which matches against the returned text) and a cache hit behave identically.
Cache layout: first line = title, then the text (PageCache stores a single string).
"""

from __future__ import annotations

import asyncio
import codecs
import contextlib
import io
import ipaddress
import logging
import re
import socket
from collections import OrderedDict
from html.parser import HTMLParser
from urllib.parse import urljoin, urlsplit

import httpx

from ..page_cache import PageCache, normalise_url
from .errors import UNREACHABLE, FetchError

_PDF_TYPES = {"application/pdf", "application/x-pdf"}
_ALLOWED_TYPES = {"text/html", "text/plain", "text/markdown", "application/xhtml+xml"} | _PDF_TYPES
_PDF_MAX_BYTES = 8_000_000
_PDF_MAX_PAGES = 40
# An honest "compatible" bot UA: a spoofed full-browser UA is 403ed by sites that fingerprint the client
# (Wikipedia answers a descriptive bot UA with 200 and a Chrome UA from httpx with 403).
_DEFAULT_UA = "Mozilla/5.0 (compatible; myencubetore-research/0.3; +local)"
_ACCEPT = ("text/html,application/xhtml+xml,application/pdf;q=0.9,text/plain;q=0.8,*/*;q=0.1")
_ALLOWED_PORTS = (80, 443)
_MAX_HTML_CHARS = 500_000  # parsing runs in an uncancellable thread: keep it short
_SKIP = {"script", "style", "noscript", "svg", "nav", "footer", "header", "aside", "form", "template"}
_BLOCK = {"p", "div", "br", "li", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6", "tr", "table",
          "section", "article", "blockquote", "pre", "main", "dd", "dt", "dl", "figure", "figcaption"}
_VOID = {"br", "hr", "img", "meta", "link", "input", "area", "base", "col", "embed", "source", "track", "wbr"}
_META_CHARSET = re.compile(rb"""<meta[^>]+charset\s*=\s*["']?\s*([A-Za-z0-9_\-:.]+)""", re.I)
_MAX_REDIRECTS = 5
_MAX_HOST_LOCKS = 256


def _ip_blocked(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    if isinstance(ip, ipaddress.IPv6Address):
        embedded = ip.ipv4_mapped or ip.sixtofour
        if embedded is None and ip.teredo is not None:
            embedded = ip.teredo[1]
        if embedded is not None and _ip_blocked(embedded):
            return True
        if ip in ipaddress.ip_network("64:ff9b::/96") or ip in ipaddress.ip_network("64:ff9b:1::/48"):
            return True  # NAT64 can reach arbitrary IPv4 hosts
        if embedded is not None:
            return False
    return (ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_multicast or ip.is_reserved
            or ip.is_unspecified or not ip.is_global)


def _parse_ip(host: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    try:
        return ipaddress.ip_address(host.split("%", 1)[0])
    except ValueError:
        return None


class _Text(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self.title = ""
        self._stack: list[str] = []
        self._in_title = False

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in _VOID:
            if tag == "br" and not self._stack:
                self.parts.append("\n")
            return
        if tag == "title":
            self._in_title = True
        if tag in _SKIP:
            self._stack.append(tag)
        elif tag in _BLOCK and not self._stack:
            self.parts.append("\n\n")

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag == "br" and not self._stack:
            self.parts.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if tag == "title":
            self._in_title = False
        if tag in _SKIP and tag in self._stack:
            while self._stack and self._stack.pop() != tag:
                pass
        elif tag in _BLOCK and not self._stack:
            self.parts.append("\n\n")

    def handle_data(self, data: str) -> None:
        if self._in_title:
            self.title += data
        elif not self._stack:
            self.parts.append(data)


def extract_text(html: str) -> tuple[str, str]:
    """(title, readable text) with collapsed whitespace and paragraph breaks kept."""
    p = _Text()
    with contextlib.suppress(Exception):  # malformed markup: keep what was parsed
        p.feed(html)
        p.close()
    raw = "".join(p.parts)
    paras = []
    for chunk in re.split(r"\n\s*\n", raw):
        lines = [" ".join(ln.split()) for ln in chunk.split("\n")]
        para = "\n".join(ln for ln in lines if ln)
        if para:
            paras.append(para)
    return " ".join(p.title.split()), "\n\n".join(paras)


def _decode(body: bytes, content_type: str, is_html: bool) -> str:
    if body.startswith(codecs.BOM_UTF8):
        return body[3:].decode("utf-8", errors="replace")
    if body.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)):
        return body.decode("utf-16", errors="replace")
    charset = None
    m = re.search(r"charset\s*=\s*[\"']?([\w\-:.]+)", content_type, re.I)
    if m:
        charset = m.group(1)
    elif is_html:
        mm = _META_CHARSET.search(body[:4096])
        if mm:
            charset = mm.group(1).decode("ascii", "ignore")
    if charset and not charset.lower().replace("_", "-").startswith(("utf-7", "utf-16", "utf-32")):
        try:
            codecs.lookup(charset)
            return body.decode(charset, errors="replace")
        except (LookupError, ValueError):
            pass
    return body.decode("utf-8", errors="replace")


def _sniff(body: bytes) -> str | None:
    """Content type for a response without one: html, plain text, or None (binary)."""
    head = body[:2048]
    if b"\x00" in head or head.startswith((b"%PDF", b"\x89PNG", b"GIF8", b"\xff\xd8", b"PK\x03\x04")):
        return None
    low = head.lstrip(codecs.BOM_UTF8).lstrip().lower()
    if low.startswith((b"<!doctype html", b"<html", b"<head", b"<body", b"<title", b"<p", b"<div")) \
            or b"<html" in low:
        return "text/html"
    return "text/plain"


def _ascii_host(host: str) -> str:
    """IDNA-encoded (A-label) host; raises UnicodeError for an invalid name."""
    return host.encode("idna").decode("ascii") if not host.isascii() else host


def _is_html(ctype: str) -> bool:
    return ctype in ("text/html", "application/xhtml+xml")


def extract_pdf(data: bytes, max_chars: int, max_pages: int = _PDF_MAX_PAGES) -> tuple[str, str, bool]:
    """(title, text, truncated) from a PDF. Pure Python (pypdf); bounded by pages and characters.
    Raises FetchError for unreadable, encrypted or text-less (scanned) documents."""
    from pypdf import PdfReader
    from pypdf.errors import PyPdfError

    logging.getLogger("pypdf").setLevel(logging.ERROR)  # font-warning noise

    try:
        reader = PdfReader(io.BytesIO(data))
        if reader.is_encrypted:
            raise FetchError("PDF is encrypted")
        meta = reader.metadata
        title = " ".join(str(getattr(meta, "title", "") or "").split())[:300]
        pages = reader.pages
        total = len(pages)
        parts: list[str] = []
        size = 0
        truncated = total > max_pages
        for i in range(min(total, max_pages)):
            chunk = "\n".join(" ".join(ln.split()) for ln in (pages[i].extract_text() or "").splitlines())
            chunk = "\n".join(ln for ln in chunk.split("\n") if ln)
            if chunk:
                parts.append(chunk)
                size += len(chunk)
            if size > max_chars:
                truncated = True
                break
    except FetchError:
        raise
    except (PyPdfError, ValueError, KeyError, TypeError, RecursionError, OSError):
        raise FetchError("PDF could not be read") from None
    text = "\n\n".join(parts)
    if not text:
        raise FetchError("PDF has no extractable text (scanned or image-only)")
    return title, text, truncated


def _plain(decoded: str) -> str:
    return "\n".join(" ".join(ln.split()) for ln in decoded.splitlines()).strip()


class HttpFetcher:
    def __init__(self, page_cache: PageCache, client: httpx.AsyncClient | None = None, *,
                 max_bytes: int = 2_000_000, timeout: float = 15.0, max_text_chars: int = 60_000,
                 user_agent: str = _DEFAULT_UA) -> None:
        self._cache = page_cache
        self._client = client
        self._own: httpx.AsyncClient | None = None
        self._own_loop: asyncio.AbstractEventLoop | None = None
        self.max_bytes = max_bytes
        self.timeout = timeout
        self.max_text_chars = max_text_chars
        self.user_agent = user_agent
        self._locks: OrderedDict[str, asyncio.Lock] = OrderedDict()

    def _http(self) -> httpx.AsyncClient:
        """The injected client, else a client private to this fetcher (one per running loop)."""
        if self._client is not None:
            return self._client
        loop = asyncio.get_running_loop()
        if self._own is None or self._own.is_closed or self._own_loop is not loop:
            self._own_loop = loop
            self._own = httpx.AsyncClient(
                trust_env=False, follow_redirects=False,
                limits=httpx.Limits(max_connections=16, max_keepalive_connections=0),
                timeout=httpx.Timeout(connect=10.0, read=self.timeout, write=10.0, pool=10.0))
        return self._own

    async def aclose(self) -> None:
        if self._own is not None and not self._own.is_closed:
            await self._own.aclose()

    # -- politeness ---------------------------------------------------------------------------
    def _lock_for(self, host: str) -> asyncio.Lock:
        lock = self._locks.get(host)
        if lock is None:
            if len(self._locks) >= _MAX_HOST_LOCKS:  # bounded: drop idle locks, oldest first
                for k in [k for k, v in self._locks.items() if not v.locked()][: len(self._locks) // 2 or 1]:
                    del self._locks[k]
            lock = self._locks[host] = asyncio.Lock()
        else:
            self._locks.move_to_end(host)
        return lock

    # -- SSRF ---------------------------------------------------------------------------------
    async def _resolve(self, host: str, port: int) -> list[str]:
        ip = _parse_ip(host)
        if ip is not None:
            return [str(ip)]
        try:
            infos = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
        except (OSError, UnicodeError):
            raise FetchError(UNREACHABLE) from None
        addrs = list(dict.fromkeys(i[4][0] for i in infos))
        if not addrs:
            raise FetchError(UNREACHABLE)
        return addrs

    async def _vet(self, url: str) -> tuple[httpx.URL, str, str]:
        """Validate a URL; returns (pinned URL, ascii host, vetted ip)."""
        parts = urlsplit(url)
        if parts.scheme not in ("http", "https"):
            raise FetchError("only http and https URLs are allowed")
        if parts.username is not None or parts.password is not None or "@" in parts.netloc:
            raise FetchError("URLs with credentials are not allowed")
        host, port = parts.hostname, parts.port  # ValueError on a bad netloc: caught in fetch()
        if not host:
            raise FetchError("invalid URL")
        host = _ascii_host(host)
        port = port or (443 if parts.scheme == "https" else 80)
        if port not in _ALLOWED_PORTS:
            raise FetchError(UNREACHABLE)
        addrs = await self._resolve(host, port)
        for a in addrs:
            ip = _parse_ip(a)
            if ip is None or _ip_blocked(ip):
                raise FetchError(UNREACHABLE)
        pinned = httpx.URL(url).copy_with(host=addrs[0], fragment=None)
        return pinned, host, addrs[0]

    # -- fetch --------------------------------------------------------------------------------
    @staticmethod
    def _result(url: str, final_url: str, title: str, text: str, truncated: bool, key: str) -> dict[str, str]:
        out = {"url": url, "title": title, "text": text, "cacheKey": key, "finalUrl": final_url}
        if truncated:
            out["truncated"] = "true"
        return out

    async def fetch(self, url: str) -> dict[str, str]:
        if len(url) > 2048:
            raise FetchError("URL too long")
        try:
            doc = await self._cache.aget_page(url)
            if doc is not None and str(doc["content_type"]) in _ALLOWED_TYPES:
                return self._result(url, str(doc["final_url"]), str(doc["title"]), str(doc["text"]),
                                    bool(doc.get("truncated")), self._cache.key(url))
            async with asyncio.timeout(self.timeout) as deadline:
                final_url, ctype, title, text, truncated = await self._fetch_network(url, deadline)
            key = await self._cache.aput_page(url, final_url=final_url, content_type=ctype, title=title,
                                              text=text, truncated=truncated)
        except TimeoutError:
            raise FetchError("fetch timed out") from None
        except FetchError:
            raise
        except httpx.InvalidURL:
            raise FetchError("invalid URL") from None
        except httpx.HTTPError as e:
            raise FetchError(f"network error ({type(e).__name__})") from None
        except (ValueError, UnicodeError):
            raise FetchError("invalid URL") from None
        return self._result(url, final_url, title, text, truncated, key)

    async def _read_body(self, resp: httpx.Response, limit: int | None = None) -> tuple[bytes, bool]:
        """Raw (never decoded) body up to `limit` (default max_bytes); second item: the body was cut."""
        limit = self.max_bytes if limit is None else limit
        body = bytearray()
        if resp.is_stream_consumed:  # in-memory response from a custom transport: bytes already decoded
            data = resp.content
            return data[:limit], len(data) > limit
        async for chunk in resp.aiter_raw():
            body += chunk
            if len(body) > limit:
                del body[limit:]
                return bytes(body), True
        return bytes(body), False

    async def _fetch_network(
        self, url: str, deadline: asyncio.Timeout | None = None
    ) -> tuple[str, str, str, str, bool]:
        client = self._http()
        current = url
        for _ in range(_MAX_REDIRECTS + 1):
            pinned, host, _ip = await self._vet(current)
            parts = urlsplit(current)
            hostport = f"[{host}]" if ":" in host else host
            if parts.port is not None:
                hostport += f":{parts.port}"
            lock = self._lock_for(host.lower())
            if deadline is not None and lock.locked():
                deadline.reschedule(None)  # queued behind another fetch to this host: that wait is not ours
            async with lock:
                if deadline is not None:
                    deadline.reschedule(asyncio.get_running_loop().time() + self.timeout)
                req = client.build_request(
                    "GET", pinned,
                    headers={"Host": hostport, "User-Agent": self.user_agent,
                             "Accept-Encoding": "identity", "Connection": "close",
                             "Accept": _ACCEPT, "Accept-Language": "en-US,en;q=0.9"},
                    extensions={"sni_hostname": host})
                resp = await client.send(req, stream=True, follow_redirects=False)
                try:
                    if resp.status_code in (301, 302, 303, 307, 308):
                        loc = resp.headers.get("location")
                        if not loc:
                            raise FetchError("redirect without location")
                        current = urljoin(current, loc)
                        continue
                    if resp.status_code != 200:
                        raise FetchError(f"HTTP {resp.status_code}")
                    if resp.headers.get("content-encoding", "").strip().lower() not in ("", "identity"):
                        raise FetchError("unsupported content encoding")
                    ctype = resp.headers.get("content-type", "").split(";")[0].strip().lower()
                    pdf_url = urlsplit(current).path.lower().endswith(".pdf")
                    if ctype == "application/octet-stream" and pdf_url:
                        ctype = "application/pdf"
                    if ctype and ctype not in _ALLOWED_TYPES:
                        raise FetchError(f"unsupported content type {ctype}")
                    body, truncated = await self._read_body(
                        resp, _PDF_MAX_BYTES if ctype in _PDF_TYPES else None)
                    ct_header = resp.headers.get("content-type", "")
                finally:
                    await resp.aclose()
            if ctype in _PDF_TYPES or (not ctype and body.startswith(b"%PDF")):
                if truncated:
                    raise FetchError(f"PDF is larger than {_PDF_MAX_BYTES // 1_000_000} MB")
                title, text, truncated = await asyncio.to_thread(extract_pdf, body, self.max_text_chars)
                if len(text) > self.max_text_chars:
                    text, truncated = text[: self.max_text_chars], True
                return current, "application/pdf", title, text, truncated
            if not ctype:
                sniffed = _sniff(body)
                if sniffed is None:
                    raise FetchError("unsupported content type unknown")
                ctype = sniffed
            decoded = _decode(body, ct_header, _is_html(ctype))
            if truncated:
                decoded = decoded.rstrip("\ufffd")  # a multibyte character cut by the size cap
            if _is_html(ctype):
                if len(decoded) > _MAX_HTML_CHARS:
                    decoded, truncated = decoded[:_MAX_HTML_CHARS], True
                title, text = await asyncio.to_thread(extract_text, decoded)
            else:
                title, text = "", _plain(decoded)
            if not text:
                raise FetchError("page has no readable text")
            if len(text) > self.max_text_chars:
                text, truncated = text[: self.max_text_chars], True
            return current, ctype, title[:300], text, truncated
        raise FetchError("too many redirects")


__all__ = ["HttpFetcher", "extract_text", "normalise_url"]
