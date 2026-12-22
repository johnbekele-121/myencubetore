from __future__ import annotations

import json
import logging
from contextlib import contextmanager

import httpx
import pytest
from mye_agents.search.backends import (
    AnthropicNativeSearch,
    BraveSearch,
    OffSearch,
    TavilySearch,
    normalise_results,
)
from mye_agents.search.errors import FetchError

KEY = "sk-search-SECRETSECRET1234"


@contextmanager
def resolver():
    yield KEY


def client(handler):
    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


async def test_brave_shape_and_parse():
    seen = []

    def h(req):
        seen.append(req)
        return httpx.Response(200, json={"web": {"results": [
            {"title": "A", "url": "https://x.test/a#f", "description": "da"},
            {"title": "A dup", "url": "https://X.test/a", "description": "dup"},
            {"title": "bad", "url": "javascript:alert(1)"},
            {"title": "B", "url": "https://x.test/b", "description": "db"}]}})
    out = await BraveSearch(resolver, client(h)).search("hello world", 5)
    r = seen[0]
    assert r.method == "GET" and r.url.host == "api.search.brave.com" and r.url.params["q"] == "hello world"
    assert r.headers["x-subscription-token"] == KEY
    assert out == [{"title": "A", "url": "https://x.test/a", "snippet": "da"},
                   {"title": "B", "url": "https://x.test/b", "snippet": "db"}]


async def test_tavily_shape_and_cap():
    seen = []

    def h(req):
        seen.append(req)
        return httpx.Response(200, json={"results": [
            {"title": f"t{i}", "url": f"https://x.test/{i}", "content": "c"} for i in range(10)]})
    out = await TavilySearch(resolver, client(h)).search("q", 99)
    body = json.loads(seen[0].content)
    assert seen[0].method == "POST" and str(seen[0].url) == "https://api.tavily.com/search"
    assert body["query"] == "q" and body["max_results"] == 10
    assert len(out) == 10
    assert len(await TavilySearch(resolver, client(h)).search("q", 0)) == 1


async def test_anthropic_native_shape_and_parse():
    seen = []

    def h(req):
        seen.append(req)
        return httpx.Response(200, json={"content": [
            {"type": "text", "text": "searching"},
            {"type": "web_search_tool_result", "tool_use_id": "x", "content": [
                {"type": "web_search_result", "title": "T", "url": "https://n.test/1", "page_age": "x"},
                {"type": "web_search_result", "title": "U", "url": "https://n.test/2"}]}]})
    s = AnthropicNativeSearch("https://api.anthropic.com/", resolver, "claude-x", client(h))
    out = await s.search("what", 5)
    r = seen[0]
    body = json.loads(r.content)
    assert str(r.url) == "https://api.anthropic.com/v1/messages" and r.headers["x-api-key"] == KEY
    assert body["model"] == "claude-x"
    assert body["tools"] == [{"type": "web_search_20250305", "name": "web_search", "max_uses": 1}]
    assert out == [{"title": "T", "url": "https://n.test/1", "snippet": ""},
                   {"title": "U", "url": "https://n.test/2", "snippet": ""}]


async def test_off_search():
    s = OffSearch()
    assert await s.search("x", 5) == [] and "off" in s.note


@pytest.mark.parametrize("cls", [BraveSearch, TavilySearch])
async def test_errors_are_short_and_never_leak_key(cls, caplog):
    caplog.set_level(logging.DEBUG)

    def h(req):
        return httpx.Response(401, text=f"bad key {KEY}")
    with pytest.raises(FetchError) as e:
        await cls(resolver, client(h)).search("q", 3)
    assert str(e.value) == "search key rejected"

    def boom(req):
        raise httpx.ConnectError(f"conn {KEY}")
    with pytest.raises(FetchError) as e2:
        await cls(resolver, client(boom)).search("q", 3)
    assert KEY not in str(e2.value)
    assert KEY not in caplog.text and "SECRETSECRET" not in caplog.text


async def test_missing_key_message():
    @contextmanager
    def none():
        raise KeyError("search:key")
        yield
    with pytest.raises(FetchError, match="no search key"):
        await BraveSearch(none, client(lambda r: httpx.Response(200))).search("q", 1)


def test_normalise_dedupe():
    out = normalise_results([{"url": "https://a.test"}, {"url": "https://a.test/"}, {"url": "ftp://a"}], 5)
    assert [r["url"] for r in out] == ["https://a.test/"]


# ---- review fix round --------------------------------------------------------------------------

OK_NATIVE = {"content": [{"type": "web_search_tool_result", "content": [
    {"type": "web_search_result", "title": "T", "url": "https://n.test/1"}]}],
    "usage": {"input_tokens": 100, "output_tokens": 20}}


@pytest.mark.parametrize("base", ["https://proxy.test/v1", "https://proxy.test/v1/", "https://proxy.test"])
async def test_native_url_never_doubles_v1(base):
    seen = []

    def h(req):
        seen.append(req)
        return httpx.Response(200, json=OK_NATIVE)
    await AnthropicNativeSearch(base, resolver, "m", client(h)).search("q", 3)
    assert str(seen[0].url) == "https://proxy.test/v1/messages"


async def test_native_headers_timeout_and_key_not_overridable():
    seen = []

    def h(req):
        seen.append(req)
        return httpx.Response(200, json=OK_NATIVE)
    s = AnthropicNativeSearch("https://p.test", resolver, "m", client(h),
                              headers={"x-gateway": "g1", "x-api-key": "attacker"})
    await s.search("q", 3)
    r = seen[0]
    assert r.headers["x-gateway"] == "g1" and r.headers["x-api-key"] == KEY
    assert r.extensions["timeout"]["read"] == 30.0


async def test_native_budget_precheck_before_call_and_usage_after():
    from mye_agents.router import BudgetExceeded
    calls, used = [], []

    def deny():
        raise BudgetExceeded("daily token budget of 10 reached")

    def h(req):
        calls.append(req)
        return httpx.Response(200, json=OK_NATIVE)
    s = AnthropicNativeSearch("https://p.test", resolver, "m", client(h), precheck=deny, on_usage=used.append)
    with pytest.raises(BudgetExceeded):
        await s.search("q", 3)
    assert not calls and not used
    s = AnthropicNativeSearch("https://p.test", resolver, "m", client(h), precheck=lambda: None,
                              on_usage=used.append)
    await s.search("q", 3)
    assert used == [120]


@pytest.mark.parametrize("status", [400, 403, 404])
async def test_native_falls_back_permanently_with_one_warning(status, caplog):
    calls = []

    def h(req):
        calls.append(req)
        return httpx.Response(status, text=f"nope {KEY}")
    gone = []
    s = AnthropicNativeSearch("https://p.test", resolver, "m", client(h), on_disable=lambda: gone.append(1))
    with caplog.at_level(logging.WARNING):
        assert await s.search("q", 3) == []
        assert await s.search("q", 3) == []
    assert len(calls) == 1 and gone == [1] and s.disabled and "off" in (s.note or "")
    warns = [r for r in caplog.records if "native web search is not available" in r.getMessage()]
    assert len(warns) == 1 and KEY not in caplog.text


async def test_native_falls_back_to_key_backend_when_given():
    def h(req):
        if req.url.host == "p.test":
            return httpx.Response(404)
        return httpx.Response(200, json={"web": {"results": [{"title": "B", "url": "https://b.test/",
                                                              "description": "d"}]}})
    s = AnthropicNativeSearch("https://p.test", resolver, "m", client(h),
                              fallback=BraveSearch(resolver, client(h)))
    assert (await s.search("q", 3))[0]["title"] == "B"


async def test_native_other_errors_do_not_disable():
    s = AnthropicNativeSearch("https://p.test", resolver, "m", client(lambda r: httpx.Response(500)))
    with pytest.raises(FetchError, match="HTTP 500"):
        await s.search("q", 3)
    assert not s.disabled


@pytest.mark.parametrize("cls", [BraveSearch, TavilySearch])
async def test_response_body_and_row_caps(cls):
    def huge(req):
        async def gen():
            for _ in range(40):
                yield b" " * 100_000
        return httpx.Response(200, content=gen())
    with pytest.raises(FetchError, match="too large"):
        await cls(resolver, client(huge)).search("q", 3)

    def many(req):
        rows = [{"title": f"t{i}", "url": f"https://x.test/{i}", "content": "c", "description": "d"}
                for i in range(500)]
        return httpx.Response(200, json={"results": rows, "web": {"results": rows}})
    assert len(await cls(resolver, client(many)).search("q", 4)) == 4
