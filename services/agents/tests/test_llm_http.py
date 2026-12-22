import httpx
import pytest
from mye_agents.llm.http import SseEvent, aclose_shared, iter_sse, shared_client


async def _parse(body: bytes) -> list[SseEvent]:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=body, headers={"content-type": "text/event-stream"})

    async with (
        httpx.AsyncClient(transport=httpx.MockTransport(handler)) as c,
        c.stream("GET", "http://x/") as resp,
    ):
        return [e async for e in iter_sse(resp)]


async def test_basic_and_event_name():
    evs = await _parse(b"event: message_start\ndata: {\"a\":1}\n\ndata: second\n\n")
    assert evs == [SseEvent("message_start", '{"a":1}'), SseEvent("", "second")]


async def test_multiline_data_joined():
    assert await _parse(b"data: a\ndata: b\ndata:c\n\n") == [SseEvent("", "a\nb\nc")]


async def test_comments_ignored_and_done_passthrough():
    evs = await _parse(b": keepalive\n\ndata: x\n: note\n\ndata: [DONE]\n\n")
    assert evs == [SseEvent("", "x"), SseEvent("", "[DONE]")]


async def test_flush_pending_at_eof():
    assert await _parse(b"event: e\ndata: tail") == [SseEvent("e", "tail")]


async def test_only_one_leading_space_stripped_and_crlf():
    assert await _parse(b"data:   two\r\n\r\n") == [SseEvent("", "  two")]


async def test_empty_data_line_and_no_data_event_skipped():
    assert await _parse(b"event: ping\n\ndata:\n\n") == [SseEvent("", "")]


async def test_shared_client_is_singleton_and_configured():
    await aclose_shared()
    c = shared_client()
    assert shared_client() is c
    assert c.follow_redirects is False
    assert c.timeout.read == 120.0 and c.timeout.connect == 10.0
    assert c.timeout.write == 30.0 and c.timeout.pool == 10.0
    assert c.auth is None or "Authorization" not in c.headers
    await aclose_shared()
    assert shared_client() is not c
    await aclose_shared()


async def test_sse_line_too_long_raises():
    from mye_agents.llm.provider import ProviderError

    big = b"data: " + b"x" * 1_000_001 + b"\n\n"
    with pytest.raises(ProviderError, match="SSE line too long"):
        await _parse(big)


def test_shared_client_per_event_loop():
    import asyncio

    async def get():
        return shared_client(), shared_client()

    a1, a2 = asyncio.run(get())
    b1, _ = asyncio.run(get())
    assert a1 is a2
    assert b1 is not a1  # new loop -> new client


async def test_aclose_shared_closes_current_loop_client():
    c = shared_client()
    await aclose_shared()
    assert c.is_closed
