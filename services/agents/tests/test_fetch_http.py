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
    assert r.headers["user-agent"].startswith("Mozilla/5.0 (compatible; myencubetore")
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
    for ct in ("application/zip", "image/png", ""):
        with pytest.raises(FetchError, match="unsupported content type"):
            await make(tmp_path, ok(b"PK\x03\x04", ct)).fetch("https://a.test/")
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


# ---- review fix round: hardening -----------------------------------------------------------------

import threading  # noqa: E402

from mye_agents.search import fetch as fetch_mod  # noqa: E402
from mye_agents.search.errors import UNREACHABLE  # noqa: E402


async def test_unresolved_and_blocked_share_one_message(tmp_path, monkeypatch):
    dns(monkeypatch, {"internal.test": ["10.0.0.7"]})
    msgs = set()
    for url in ("https://nope.test/", "https://internal.test/", "http://10.0.0.7/", "https://a.test:8443/"):
        with pytest.raises(FetchError) as e:
            await make(tmp_path, ok()).fetch(url)
        msgs.add(str(e.value))
    assert msgs == {UNREACHABLE} and "10." not in UNREACHABLE and "resolve" not in UNREACHABLE


async def test_only_ports_80_and_443(tmp_path, monkeypatch):
    dns(monkeypatch, {"a.test": ["93.184.216.34"]})
    for url in ("http://a.test:80/", "https://a.test:443/", "http://a.test/"):
        assert (await make(tmp_path, ok()).fetch(url))["title"] == "My Page"
    for url in ("http://a.test:22/", "https://a.test:6379/", "http://a.test:8080/"):
        with pytest.raises(FetchError, match="blocked"):
            await make(tmp_path, ok()).fetch(url)


async def test_encoded_body_refused_and_identity_requested(tmp_path, monkeypatch):
    dns(monkeypatch, {"a.test": ["93.184.216.34"]})
    import gzip
    bomb = gzip.compress(b"A" * 5_000_000)
    seen = []

    def h(req):
        seen.append(req)
        return httpx.Response(200, content=bomb, headers={"content-type": "text/html",
                                                           "content-encoding": "gzip"})
    with pytest.raises(FetchError, match="content encoding"):
        await make(tmp_path, h).fetch("https://a.test/")
    assert seen[0].headers["accept-encoding"] == "identity" and seen[0].headers["connection"] == "close"


async def test_idna_host_for_resolution_host_header_and_sni(tmp_path, monkeypatch):
    dns(monkeypatch, {"xn--bcher-kva.test": ["93.184.216.34"]})
    seen = []

    def h(req):
        seen.append(req)
        return httpx.Response(200, content=b"hello", headers={"content-type": "text/plain"})
    await make(tmp_path, h).fetch("https://bücher.test/x")
    assert seen[0].headers["host"] == "xn--bcher-kva.test"
    assert seen[0].extensions["sni_hostname"] == "xn--bcher-kva.test"


@pytest.mark.parametrize("url", ["http://[::1", "https://" + "ü" * 70 + ".test/", "http://a.test:99999/",
                                 "https://[bad/", "http://a b.test/\x00"])
async def test_malformed_input_is_fetch_error(tmp_path, monkeypatch, url):
    dns(monkeypatch, {})
    with pytest.raises(FetchError) as e:
        await make(tmp_path, ok()).fetch(url)
    assert len(str(e.value)) < 80


async def test_default_client_is_private_no_env_no_keepalive(tmp_path):
    f = HttpFetcher(PageCache(tmp_path))
    c = f._http()
    assert c is f._http() and c._trust_env is False
    assert c._transport._pool._max_keepalive_connections == 0
    from mye_agents.llm.http import shared_client
    assert c is not shared_client()
    await f.aclose()
    assert c.is_closed


async def test_html_parsing_runs_in_a_thread_with_input_cap(tmp_path, monkeypatch):
    dns(monkeypatch, {"a.test": ["93.184.216.34"]})
    seen: list[tuple[str, int]] = []
    real = fetch_mod.extract_text

    def spy(html):
        seen.append((threading.current_thread().name, len(html)))
        return real(html)
    monkeypatch.setattr(fetch_mod, "extract_text", spy)
    monkeypatch.setattr(fetch_mod, "_MAX_HTML_CHARS", 500)
    page = await make(tmp_path, ok(b"<p>" + b"word " * 1000 + b"</p>")).fetch("https://a.test/")
    assert seen[0][0] != threading.main_thread().name and seen[0][1] == 500
    assert page["truncated"] == "true"


async def test_bom_sniffing_and_truncation_note(tmp_path, monkeypatch):
    dns(monkeypatch, {"a.test": ["93.184.216.34"]})
    p = await make(tmp_path, ok(b"\xef\xbb\xbfhello bom", "text/plain")).fetch("https://a.test/1")
    assert p["text"] == "hello bom" and "truncated" not in p
    p = await make(tmp_path, ok(b"\xef\xbb\xbf<html><title>T</title><p>sniffed</p></html>", "")).fetch(
        "https://a.test/2")
    assert (p["title"], p["text"]) == ("T", "sniffed")
    p = await make(tmp_path, ok(b"plain words here", "")).fetch("https://a.test/3")
    assert p["text"] == "plain words here"
    with pytest.raises(FetchError, match="unsupported content type"):
        await make(tmp_path, ok(b"PK\x03\x04\x00\x01", "")).fetch("https://a.test/4")
    big = "café ".encode() * 10
    p = await make(tmp_path, ok(big, "text/plain"), max_bytes=21).fetch("https://a.test/5")
    assert p["truncated"] == "true" and "�" not in p["text"]
    p = await make(tmp_path, ok(b"x" * 500, "text/plain"), max_text_chars=100).fetch("https://a.test/6")
    assert len(p["text"]) == 100 and p["truncated"] == "true"


async def test_cache_ttl_content_type_and_final_url(tmp_path, monkeypatch):
    dns(monkeypatch, {"a.test": ["93.184.216.34"]})
    calls = []
    now = [1_000_000.0]
    cache = PageCache(tmp_path, clock=lambda: now[0])

    def h(req):
        calls.append(req)
        if req.headers["host"] == "a.test" and req.url.path == "/old":
            return httpx.Response(301, headers={"location": "https://a.test/new"})
        return httpx.Response(200, content=b"<p>content</p>", headers={"content-type": "text/html"})
    f = HttpFetcher(cache, httpx.AsyncClient(transport=httpx.MockTransport(h)))
    p = await f.fetch("https://a.test/old")
    assert p["finalUrl"] == "https://a.test/new" and p["url"] == "https://a.test/old"
    n = len(calls)
    assert await f.fetch("https://a.test/old") == p and len(calls) == n  # hit, final url kept
    now[0] += 8 * 24 * 3600  # past the 7 day TTL
    await f.fetch("https://a.test/old")
    assert len(calls) > n
    # a cached entry whose stored content type is not allowed is not served
    cache.put_page("https://a.test/bin", final_url="https://a.test/bin", content_type="application/zip",
                   title="", text="secret")
    n = len(calls)
    page = await f.fetch("https://a.test/bin")
    assert page["text"] == "content" and len(calls) == n + 1


async def test_html_is_truncated_before_the_parser_thread(tmp_path, monkeypatch):
    from mye_agents.search import fetch as fetch_mod

    assert fetch_mod._MAX_HTML_CHARS == 500_000
    dns(monkeypatch, {"big.test": ["93.184.216.34"]})
    seen = []
    real = fetch_mod.extract_text
    monkeypatch.setattr(fetch_mod, "extract_text", lambda h: (seen.append(len(h)), real(h))[1])
    body = (b"<html><body><p>head text</p>" + b"<p>filler filler</p>" * 60_000
            + b"<p>TAIL-MARK</p></body></html>")
    assert len(body) > 500_000
    f = make(tmp_path, ok(body))
    res = await f.fetch("https://big.test/p")
    assert seen == [500_000] and "TAIL-MARK" not in res["text"]


def make_pdf(pages: list[str], title: str = "") -> bytes:
    """A tiny valid PDF with one Helvetica text line per page (generated, no fixture file)."""
    n = len(pages)
    kids = " ".join(f"{4 + 2 * i} 0 R" for i in range(n))
    objs: dict[int, bytes] = {
        1: b"<< /Type /Catalog /Pages 2 0 R >>",
        2: f"<< /Type /Pages /Kids [{kids}] /Count {n} >>".encode(),
        3: b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    }
    for i, text in enumerate(pages):
        stream = f"BT /F1 12 Tf 72 720 Td ({text}) Tj ET".encode()
        objs[4 + 2 * i] = (f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents {5 + 2 * i} 0 R "
                           "/Resources << /Font << /F1 3 0 R >> >> >>").encode()
        objs[5 + 2 * i] = f"<< /Length {len(stream)} >>\nstream\n".encode() + stream + b"\nendstream"
    info_no = 4 + 2 * n
    if title:
        objs[info_no] = f"<< /Title ({title}) >>".encode()
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for num, body in objs.items():
        offsets.append(len(out))
        out += f"{num} 0 obj\n".encode() + body + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode()
    for off in offsets:
        out += f"{off:010d} 00000 n \n".encode()
    info = f" /Info {info_no} 0 R" if title else ""
    out += f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R{info} >>\nstartxref\n{xref}\n%%EOF\n".encode()
    return bytes(out)


async def test_pdf_text_is_extracted(tmp_path, monkeypatch):
    dns(monkeypatch, {"a.test": ["93.184.216.34"]})
    pdf = make_pdf(["Synthetic annual report page one", "Second page of the report"], title="Example Report")
    page = await make(tmp_path, ok(pdf, "application/pdf")).fetch("https://a.test/report.pdf")
    assert page["title"] == "Example Report"
    assert "Synthetic annual report page one" in page["text"] and "Second page" in page["text"]
    assert "truncated" not in page


async def test_pdf_by_sniff_and_octet_stream_extension(tmp_path, monkeypatch):
    dns(monkeypatch, {"a.test": ["93.184.216.34"]})
    pdf = make_pdf(["Sniffed document text"])
    assert "Sniffed" in (await make(tmp_path, ok(pdf, "")).fetch("https://a.test/x"))["text"]
    p = await make(tmp_path, ok(pdf, "application/octet-stream")).fetch("https://a.test/files/doc.PDF")
    assert "Sniffed" in p["text"]
    with pytest.raises(FetchError, match="unsupported content type"):
        await make(tmp_path, ok(pdf, "application/octet-stream")).fetch("https://a.test/files/blob")


async def test_pdf_is_cached_and_text_capped(tmp_path, monkeypatch):
    dns(monkeypatch, {"a.test": ["93.184.216.34"]})
    calls = []

    def h(req):
        calls.append(req)
        return httpx.Response(200, content=make_pdf(["word " * 100]),
                              headers={"content-type": "application/pdf"})
    f = make(tmp_path, h, max_text_chars=50)
    p1 = await f.fetch("https://a.test/r.pdf")
    assert len(p1["text"]) == 50 and p1["truncated"] == "true"
    assert await f.fetch("https://a.test/r.pdf") == p1 and len(calls) == 1


async def test_pdf_page_cap(tmp_path, monkeypatch):
    from mye_agents.search import fetch as fetch_mod

    dns(monkeypatch, {"a.test": ["93.184.216.34"]})
    monkeypatch.setattr(fetch_mod, "_PDF_MAX_PAGES", 2)
    monkeypatch.setattr(fetch_mod.extract_pdf, "__defaults__", (2,))
    pdf = make_pdf(["page one text", "page two text", "page three text"])
    page = await make(tmp_path, ok(pdf, "application/pdf")).fetch("https://a.test/r.pdf")
    assert "page two" in page["text"] and "page three" not in page["text"] and page["truncated"] == "true"


async def test_pdf_byte_cap_and_bad_pdfs(tmp_path, monkeypatch):
    from mye_agents.search import fetch as fetch_mod

    dns(monkeypatch, {"a.test": ["93.184.216.34"]})
    monkeypatch.setattr(fetch_mod, "_PDF_MAX_BYTES", 300)
    with pytest.raises(FetchError, match="PDF is larger"):
        await make(tmp_path, ok(make_pdf(["x" * 400]), "application/pdf")).fetch("https://a.test/big.pdf")
    monkeypatch.setattr(fetch_mod, "_PDF_MAX_BYTES", 8_000_000)
    with pytest.raises(FetchError, match="PDF could not be read"):
        await make(tmp_path, ok(b"%PDF-1.4 this is not a pdf", "application/pdf")).fetch("https://a.test/bad.pdf")
    with pytest.raises(FetchError, match="no extractable text"):
        await make(tmp_path, ok(make_pdf([""]), "application/pdf")).fetch("https://a.test/blank.pdf")


async def test_pdf_still_goes_through_the_ssrf_guard(tmp_path, monkeypatch):
    dns(monkeypatch, {"internal.test": ["10.0.0.5"]})
    with pytest.raises(FetchError):
        await make(tmp_path, ok(make_pdf(["secret"]), "application/pdf")).fetch("https://internal.test/a.pdf")


async def test_request_headers_are_browser_like(tmp_path, monkeypatch):
    dns(monkeypatch, {"a.test": ["93.184.216.34"]})
    seen = []

    def h(req):
        seen.append(req)
        return httpx.Response(200, content=b"hello", headers={"content-type": "text/plain"})
    await make(tmp_path, h).fetch("https://a.test/")
    hd = seen[0].headers
    assert "text/html" in hd["accept"] and "application/pdf" in hd["accept"]
    assert hd["accept-language"].startswith("en") and hd["accept-encoding"] == "identity"


async def test_redirect_to_blocked_host_is_refused_but_public_redirect_followed(tmp_path, monkeypatch):
    dns(monkeypatch, {"a.test": ["93.184.216.34"], "b.test": ["93.184.216.35"], "evil.test": ["127.0.0.1"]})

    def h(req):
        path = req.url.path
        if path == "/to-b":
            return httpx.Response(302, headers={"location": "https://b.test/ok"})
        if path == "/to-evil":
            return httpx.Response(302, headers={"location": "https://evil.test/x"})
        return httpx.Response(200, content=b"landed", headers={"content-type": "text/plain"})
    f = make(tmp_path, h)
    assert (await f.fetch("https://a.test/to-b"))["finalUrl"] == "https://b.test/ok"
    with pytest.raises(FetchError):
        await f.fetch("https://a.test/to-evil")


async def test_time_queued_behind_the_same_host_does_not_count_against_the_timeout(tmp_path, monkeypatch):
    dns(monkeypatch, {"a.test": ["93.184.216.34"]})

    async def h(req):
        await asyncio.sleep(0.15)
        return httpx.Response(200, content=b"text", headers={"content-type": "text/plain"})
    f = make(tmp_path, h, timeout=0.4)
    pages = await asyncio.gather(*(f.fetch(f"https://a.test/{i}") for i in range(4)))  # 0.6s in total
    assert all(p["text"] == "text" for p in pages)
