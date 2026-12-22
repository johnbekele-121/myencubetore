"""SSRF-safe, polite page fetcher.

SSRF / DNS pinning: for every hop (the first request and each redirect, handled manually, max 5) we
resolve the host ourselves, refuse the hop if ANY resolved address is not globally routable (private,
loopback, link-local, multicast, reserved, unspecified, CGNAT, NAT64, and IPv4-mapped / 6to4 / Teredo
forms embedding such an IPv4), then send the request to the vetted IP literal with the original `Host`
header and the `sni_hostname` request extension. httpx/httpcore never resolves the name again, so DNS
rebinding between check and connect cannot change the destination, while TLS still validates the
certificate against the original hostname (SNI + hostname verification use `sni_hostname`).

Text: the extracted readable text is capped at `max_text_chars` (default 60k). The same capped text is
returned and cached, so `cite` (which matches against the returned text) and a cache hit behave identically.
Cache layout: first line = title, then the text (PageCache stores a single string).
"""

from __future__ import annotations

import asyncio
import codecs
import contextlib
import ipaddress
import re
import socket
from collections import OrderedDict
from html.parser import HTMLParser
from urllib.parse import urljoin, urlsplit

import httpx

from ..llm.http import shared_client
from ..page_cache import PageCache, normalise_url
from .errors import FetchError

_ALLOWED_TYPES = {"text/html", "text/plain", "application/xhtml+xml"}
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
    charset = None
    m = re.search(r"charset\s*=\s*[\"']?([\w\-:.]+)", content_type, re.I)
    if m:
        charset = m.group(1)
    elif is_html:
        mm = _META_CHARSET.search(body[:4096])
        if mm:
            charset = mm.group(1).decode("ascii", "ignore")
    if charset:
        try:
            codecs.lookup(charset)
            return body.decode(charset, errors="replace")
        except (LookupError, ValueError):
            pass
    return body.decode("utf-8", errors="replace")


class HttpFetcher:
    def __init__(self, page_cache: PageCache, client: httpx.AsyncClient | None = None, *,
                 max_bytes: int = 2_000_000, timeout: float = 15.0, max_text_chars: int = 60_000,
                 user_agent: str = "myencubetore/0.3 (+local)") -> None:
        self._cache = page_cache
        self._client = client
        self.max_bytes = max_bytes
        self.timeout = timeout
        self.max_text_chars = max_text_chars
        self.user_agent = user_agent
        self._locks: OrderedDict[str, asyncio.Lock] = OrderedDict()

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
        except OSError:
            raise FetchError("could not resolve host") from None
        addrs = list(dict.fromkeys(i[4][0] for i in infos))
        if not addrs:
            raise FetchError("could not resolve host")
        return addrs

    async def _vet(self, url: str) -> tuple[httpx.URL, str, str]:
        """Validate a URL; returns (pinned URL, original host, vetted ip)."""
        parts = urlsplit(url)
        if parts.scheme not in ("http", "https"):
            raise FetchError("only http and https URLs are allowed")
        if parts.username is not None or parts.password is not None or "@" in parts.netloc:
            raise FetchError("URLs with credentials are not allowed")
        try:
            host, port = parts.hostname, parts.port
        except ValueError:
            raise FetchError("invalid URL") from None
        if not host:
            raise FetchError("invalid URL")
        port = port or (443 if parts.scheme == "https" else 80)
        addrs = await self._resolve(host, port)
        for a in addrs:
            ip = _parse_ip(a)
            if ip is None or _ip_blocked(ip):
                raise FetchError("blocked: host resolves to a non-public address")
        pinned = httpx.URL(url).copy_with(host=addrs[0], fragment=None)
        return pinned, host, addrs[0]

    # -- fetch --------------------------------------------------------------------------------
    async def fetch(self, url: str) -> dict[str, str]:
        if len(url) > 2048:
            raise FetchError("URL too long")
        cached = await self._cache.aget(url)
        if cached is not None:
            title, _, text = cached.partition("\n")
            return {"url": url, "title": title, "text": text, "cacheKey": self._cache.key(url)}
        try:
            async with asyncio.timeout(self.timeout):
                title, text = await self._fetch_network(url)
        except TimeoutError:
            raise FetchError("fetch timed out") from None
        except FetchError:
            raise
        except httpx.HTTPError as e:
            raise FetchError(f"network error ({type(e).__name__})") from None
        key = await self._cache.aput(url, f"{title.replace(chr(10), ' ')}\n{text}")
        return {"url": url, "title": title, "text": text, "cacheKey": key}

    async def _fetch_network(self, url: str) -> tuple[str, str]:
        client = self._client or shared_client()
        current = url
        for _ in range(_MAX_REDIRECTS + 1):
            pinned, host, _ip = await self._vet(current)
            parts = urlsplit(current)
            hostport = host if parts.port is None else f"{host}:{parts.port}"
            if ":" in host:
                hostport = f"[{host}]" + (f":{parts.port}" if parts.port else "")
            async with self._lock_for(host.lower()):
                req = client.build_request(
                    "GET", pinned,
                    headers={"Host": hostport, "User-Agent": self.user_agent,
                             "Accept": "text/html,text/plain,application/xhtml+xml;q=0.9,*/*;q=0.1"},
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
                    ctype = resp.headers.get("content-type", "").split(";")[0].strip().lower()
                    if ctype not in _ALLOWED_TYPES:
                        raise FetchError(f"unsupported content type {ctype or 'unknown'}")
                    body = bytearray()
                    async for chunk in resp.aiter_bytes():
                        body += chunk
                        if len(body) >= self.max_bytes:
                            del body[self.max_bytes:]
                            break
                    ct_header = resp.headers.get("content-type", "")
                finally:
                    await resp.aclose()
            is_html = ctype != "text/plain"
            decoded = _decode(bytes(body), ct_header, is_html)
            if is_html:
                title, text = extract_text(decoded)
            else:
                title, text = "", "\n".join(" ".join(ln.split()) for ln in decoded.splitlines()).strip()
            if not text:
                raise FetchError("page has no readable text")
            return title[:300], text[: self.max_text_chars]
        raise FetchError("too many redirects")


__all__ = ["HttpFetcher", "extract_text", "normalise_url"]
