from __future__ import annotations

import asyncio
import socket

import httpx
import pytest
from mye_agents.page_cache import PageCache
from mye_agents.search.errors import FetchError
from mye_agents.search.fetch import HttpFetcher, extract_text

HTML = b"""<html><head><title> My  Page </title><script>var x=1;</script></head>
<body><nav>MENU LINKS</nav><header>HEAD</header><p>First   paragraph
 here.</p><p>Second paragraph.</p><style>.a{}</style><footer>FOOT</footer></body></html>"""


def dns(monkeypatch, mapping: dict[str, list[str]]):
    def fake(host, port, *a, **k):
        if host not in mapping:
            raise socket.gaierror("nope")
        return [(socket.AF_INET6 if ":" in ip else socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, port))
                for ip in mapping[host]]
    monkeypatch.setattr(socket, "getaddrinfo", fake)


def make(tmp_path, handler, **kw):
    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    return HttpFetcher(PageCache(tmp_path), client, **kw)


def ok(body=HTML, ctype="text/html; charset=utf-8"):
    return lambda req: httpx.Response(200, content=body, headers={"content-type": ctype})


@pytest.mark.parametrize("url", [
    "http://127.0.0.1/", "http://10.1.2.3/", "http://169.254.169.254/latest/meta-data",
    "http://[::1]/", "http://[fd00::1]/", "http://[::ffff:127.0.0.1]/", "http://[::ffff:7f00:1]/",
    "http://0.0.0.0/", "http://224.0.0.1/", "http://100.64.0.1/", "http://[2002:7f00:1::]/",
    "http://[64:ff9b::7f00:1]/",
])
async def test_blocks_non_public_literals(tmp_path, url):
    called = []
    f = make(tmp_path, lambda r: called.append(r) or httpx.Response(200))
    with pytest.raises(FetchError, match="blocked"):
        await f.fetch(url)
    assert not called


async def test_blocks_mixed_resolution(tmp_path, monkeypatch):
    dns(monkeypatch, {"mixed.test": ["93.184.216.34", "10.0.0.5"]})
    f = make(tmp_path, ok())
    with pytest.raises(FetchError, match="blocked"):
        await f.fetch("https://mixed.test/")


async def test_blocks_bad_scheme_and_credentials(tmp_path, monkeypatch):
    dns(monkeypatch, {"a.test": ["93.184.216.34"]})
    f = make(tmp_path, ok())
    for u in ("file:///etc/passwd", "ftp://a.test/x", "https://user:pw@a.test/", "https://user@a.test/"):
        with pytest.raises(FetchError):
            await f.fetch(u)


async def test_redirect_to_private_blocked_and_rechecked(tmp_path, monkeypatch):
    dns(monkeypatch, {"a.test": ["93.184.216.34"], "evil.test": ["169.254.169.254"]})
    seen = []

    def h(req):
        seen.append(req.url.host)
        return httpx.Response(302, headers={"location": "http://evil.test/x"})
    with pytest.raises(FetchError, match="blocked"):
        await make(tmp_path, h).fetch("https://a.test/")
    assert seen == ["93.184.216.34"]


async def test_redirect_limit_and_follow(tmp_path, monkeypatch):
    dns(monkeypatch, {"a.test": ["93.184.216.34"]})
    n = []

    def loop(req):
        n.append(1)
        return httpx.Response(302, headers={"location": "/again"})
    with pytest.raises(FetchError, match="too many redirects"):
        await make(tmp_path, loop).fetch("https://a.test/")
    assert len(n) == 6

    def hop(req):
        if req.url.path == "/":
            return httpx.Response(301, headers={"location": "/final"})
        return httpx.Response(200, content=b"hello there", headers={"content-type": "text/plain"})
    page = await make(tmp_path, hop).fetch("https://a.test/")
    assert page["text"] == "hello there"


async def test_connection_pinned_with_host_and_sni(tmp_path, monkeypatch):
    dns(monkeypatch, {"a.test": ["93.184.216.34"]})
    seen = []

    def h(req):
        seen.append(req)
        return httpx.Response(200, content=b"body text", headers={"content-type": "text/plain"})
    page = await make(tmp_path, h).fetch("https://a.test/p?q=1#frag")
    r = seen[0]
    assert r.url.host == "93.184.216.34" and r.url.path == "/p" and r.url.query == b"q=1"
    assert r.headers["host"] == "a.test" and r.extensions["sni_hostname"] == "a.test"
    assert r.headers["user-agent"].startswith("myencubetore/")
    assert page["url"] == "https://a.test/p?q=1#frag"


async def test_size_cap(tmp_path, monkeypatch):
    dns(monkeypatch, {"a.test": ["93.184.216.34"]})
    sent = []

    async def gen():
        for _ in range(100):
            sent.append(1)
            yield b"x" * 100_000

    def h(req):
        return httpx.Response(200, content=gen(), headers={"content-type": "text/plain"})
    f = make(tmp_path, h, max_text_chars=10_000_000)
    page = await f.fetch("https://a.test/")
    assert len(page["text"]) == 2_000_000 and len(sent) <= 21


async def test_content_type_rejected(tmp_path, monkeypatch):
    dns(monkeypatch, {"a.test": ["93.184.216.34"]})
    for ct in ("application/pdf", "image/png", ""):
        with pytest.raises(FetchError, match="unsupported content type"):
            await make(tmp_path, ok(b"%PDF", ct)).fetch("https://a.test/")
    with pytest.raises(FetchError, match="HTTP 404"):
        await make(tmp_path, lambda r: httpx.Response(404)).fetch("https://a.test/")


async def test_extraction_and_cache(tmp_path, monkeypatch):
    dns(monkeypatch, {"a.test": ["93.184.216.34"]})
    calls = []

    def h(req):
        calls.append(1)
        return httpx.Response(200, content=HTML, headers={"content-type": "text/html"})
    f = make(tmp_path, h)
    page = await f.fetch("https://a.test/doc")
    assert page["title"] == "My Page"
    assert page["text"] == "First paragraph\nhere.\n\nSecond paragraph."
    for bad in ("MENU", "HEAD", "FOOT", "var x"):
        assert bad not in page["text"]
    again = await f.fetch("https://a.test/doc")
    assert again == page and len(calls) == 1
    assert page["cacheKey"] == f.fetch.__self__._cache.key("https://a.test/doc")


def test_extract_nested_skip_and_entities():
    t, text = extract_text("<title>T</title><nav><nav>x</nav>still nav</nav><p>a &amp; b</p>")
    assert (t, text) == ("T", "a & b")


async def test_charset(tmp_path, monkeypatch):
    dns(monkeypatch, {"a.test": ["93.184.216.34"]})
    body = "<p>caf\xe9 cr\xe8me</p>".encode("latin-1")
    p = await make(tmp_path, ok(body, "text/html; charset=iso-8859-1")).fetch("https://a.test/1")
    assert p["text"] == "caf\xe9 cr\xe8me"
    meta = b'<meta charset="latin-1"><p>caf\xe9</p>'
    p = await make(tmp_path, ok(meta, "text/html")).fetch("https://a.test/2")
    assert p["text"] == "caf\xe9"
    p = await make(tmp_path, ok(b"<p>bad \xff byte</p>", "text/html")).fetch("https://a.test/3")
    assert "bad � byte" in p["text"]


async def test_per_host_serialisation(tmp_path, monkeypatch):
    dns(monkeypatch, {"a.test": ["93.184.216.34"], "b.test": ["93.184.216.35"]})
    active = {"a.test": 0, "b.test": 0}
    peak = {"a.test": 0, "b.test": 0}

    class T(httpx.AsyncBaseTransport):
        async def handle_async_request(self, req):
            h = req.headers["host"]
            active[h] += 1
            peak[h] = max(peak[h], active[h])
            await asyncio.sleep(0.02)
            active[h] -= 1
            return httpx.Response(200, content=b"text here", headers={"content-type": "text/plain"})
    f = HttpFetcher(PageCache(tmp_path), httpx.AsyncClient(transport=T()))
    await asyncio.gather(*(f.fetch(f"https://{h}/{i}") for h in ("a.test", "b.test") for i in range(3)))
    assert peak == {"a.test": 1, "b.test": 1}


async def test_timeout_and_network_error_messages(tmp_path, monkeypatch, caplog):
    dns(monkeypatch, {"a.test": ["93.184.216.34"]})

    async def slow(req):
        await asyncio.sleep(1)
    f = HttpFetcher(PageCache(tmp_path), httpx.AsyncClient(transport=httpx.MockTransport(slow)), timeout=0.05)
    with pytest.raises(FetchError, match="timed out"):
        await f.fetch("https://a.test/")

    def boom(req):
        raise httpx.ConnectError("secret-header-value")
    with pytest.raises(FetchError) as e:
        await make(tmp_path, boom).fetch("https://a.test/x")
    assert "secret" not in str(e.value)
