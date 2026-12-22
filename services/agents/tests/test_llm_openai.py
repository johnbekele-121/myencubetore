from __future__ import annotations

import json
from collections.abc import Callable

import httpx
import pytest
from mye_agents.llm.config import ProviderConfig, Secret
from mye_agents.llm.openai_compat import OpenAICompatProvider
from mye_agents.llm.provider import AuthError, ProviderError, ProviderUnavailable, ThrottleError, complete
from mye_agents.llm.types import (
    ChatRequest,
    Done,
    Message,
    TextBlock,
    TextDelta,
    ToolCall,
    ToolCallReady,
    ToolResult,
    ToolSpec,
)

KEY = "sk-test-0000000000"


def cfg(key: str | None = KEY, **kw) -> ProviderConfig:
    return ProviderConfig(
        id="p", protocol="openai", base_url="https://x.test/v1",
        api_key=Secret(key) if key else None, models={}, **kw,
    )


def sse(*chunks: object, done: bool = True) -> bytes:
    out = "".join(f"data: {c if isinstance(c, str) else json.dumps(c)}\n\n" for c in chunks)
    if done:
        out += "data: [DONE]\n\n"
    return out.encode()


def mk(
    handler: Callable[[httpx.Request], httpx.Response], key: str | None = KEY, **kw
) -> OpenAICompatProvider:
    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    return OpenAICompatProvider(cfg(key, **kw), client=client)


def ok(body: bytes) -> Callable[[httpx.Request], httpx.Response]:
    return lambda r: httpx.Response(200, content=body, headers={"content-type": "text/event-stream"})


def delta(content=None, tool_calls=None, finish=None, **extra):
    d: dict = {}
    if content is not None:
        d["content"] = content
    if tool_calls is not None:
        d["tool_calls"] = tool_calls
    return {"model": "m-1", "choices": [{"index": 0, "delta": d, "finish_reason": finish}], **extra}


REQ = ChatRequest(system="sys", messages=[Message.user("hi")])


async def events(p, req=REQ):
    return [e async for e in p.stream(req, "m")]


async def test_body_mapping_and_headers():
    seen: dict = {}

    def h(r: httpx.Request):
        seen["body"] = json.loads(r.content)
        seen["headers"] = r.headers
        seen["url"] = str(r.url)
        return httpx.Response(200, content=sse(delta("ok", finish="stop")))

    req = ChatRequest(
        system="sys",
        messages=[
            Message.user("q"),
            Message(
                "assistant",
                [TextBlock("thinking"), ToolCall("c1", "f", {"a": 1}), ToolCall("c2", "g", {})],
            ),
            Message(
                "user",
                [ToolResult("c1", '{"x":1}'), ToolResult("c2", "boom", is_error=True), TextBlock("go on")],
            ),
            Message("assistant", [ToolCall("c3", "f", {})]),
        ],
        tools=[ToolSpec("f", "desc", {"type": "object"})],
        max_tokens=77, temperature=0.2, tags={"persona": "market"},
    )
    await events(mk(h, headers={"x-extra": "1"}), req)
    b = seen["body"]
    assert seen["url"] == "https://x.test/v1/chat/completions"
    assert seen["headers"]["authorization"] == f"Bearer {KEY}"
    assert seen["headers"]["accept"] == "text/event-stream"
    assert seen["headers"]["x-extra"] == "1"
    assert b["stream"] is True and b["stream_options"] == {"include_usage": True}
    assert b["max_tokens"] == 77 and "max_completion_tokens" not in b and b["temperature"] == 0.2
    assert "tags" not in b and "persona" not in json.dumps(b)
    fn = {"name": "f", "description": "desc", "parameters": {"type": "object"}}
    assert b["tools"] == [{"type": "function", "function": fn}]
    m = b["messages"]
    assert m[0] == {"role": "system", "content": "sys"}
    assert m[1] == {"role": "user", "content": "q"}
    assert m[2]["content"] == "thinking"
    call = {"name": "f", "arguments": '{"a": 1}'}
    assert m[2]["tool_calls"][0] == {"id": "c1", "type": "function", "function": call}
    assert m[3] == {"role": "tool", "tool_call_id": "c1", "content": '{"x":1}'}
    assert m[4] == {"role": "tool", "tool_call_id": "c2", "content": "ERROR: boom"}
    assert m[5] == {"role": "user", "content": "go on"}
    assert m[6]["content"] is None and len(m[6]["tool_calls"]) == 1


async def test_max_completion_tokens_and_no_auth_and_no_optional_fields():
    seen: dict = {}

    def h(r: httpx.Request):
        seen["body"] = json.loads(r.content)
        seen["headers"] = r.headers
        return httpx.Response(200, content=sse(delta("ok", finish="stop")))

    req = ChatRequest(system="", messages=[Message.user("hi")], max_tokens=5)
    await events(mk(h, key=None, max_tokens_param="max_completion_tokens"), req)
    assert "authorization" not in seen["headers"]
    assert seen["body"]["max_completion_tokens"] == 5 and "max_tokens" not in seen["body"]
    assert "temperature" not in seen["body"] and "tools" not in seen["body"]
    assert seen["body"]["messages"][0]["role"] == "user"


async def test_text_streaming():
    body = sse(delta("Hel"), delta(""), delta("lo"), delta(None, finish="stop"))
    evs = await events(mk(ok(body)))
    assert [e.text for e in evs if isinstance(e, TextDelta)] == ["Hel", "lo"]
    done = evs[-1]
    assert isinstance(done, Done)
    assert done.response.text == "Hello" and done.response.stop_reason == "end_turn"
    assert done.response.model == "m-1"
    assert done.response.usage.total == 0  # no usage at all


async def test_tool_calls_fragmented_and_parallel():
    body = sse(
        delta(tool_calls=[{"index": 0, "id": "call_a", "function": {"name": "sea", "arguments": ""}}]),
        delta(tool_calls=[{"index": 0, "function": {"name": "rch", "arguments": '{"q":'}}]),
        delta(tool_calls=[{"index": 1, "id": "call_b", "function": {"name": "other", "arguments": "{}"}}]),
        delta(tool_calls=[{"index": 0, "function": {"arguments": '"x"}'}}]),
        delta(finish="tool_calls"),
    )
    evs = await events(mk(ok(body)))
    ready = [e.call for e in evs if isinstance(e, ToolCallReady)]
    assert ready == [ToolCall("call_a", "search", {"q": "x"}), ToolCall("call_b", "other", {})]
    done = evs[-1]
    assert isinstance(done, Done) and done.response.stop_reason == "tool_use"
    assert done.response.tool_calls == ready


async def test_text_then_tool_and_synth_id_and_stop_with_tools():
    body = sse(
        delta("let me"),
        delta(tool_calls=[{"index": 2, "function": {"name": "f", "arguments": "{}"}}], finish="stop"),
    )
    resp = await complete(mk(ok(body)), REQ, "m")
    assert resp.stop_reason == "tool_use"
    assert isinstance(resp.content[0], TextBlock)
    assert resp.tool_calls[0].id == "call_2"


@pytest.mark.parametrize(
    ("reason", "expected"),
    [("stop", "end_turn"), ("tool_calls", "tool_use"), ("function_call", "tool_use"),
     ("length", "max_tokens"), ("content_filter", "end_turn")],
)
async def test_finish_reasons(reason, expected):
    body = sse(delta("t"), delta(finish=reason))
    assert (await complete(mk(ok(body)), REQ, "m")).stop_reason == expected


async def test_usage_with_cached_tokens():
    usage = {"prompt_tokens": 100, "completion_tokens": 20, "prompt_tokens_details": {"cached_tokens": 64}}
    body = sse(delta("a", finish="stop"), {"model": "m-1", "choices": [], "usage": usage})
    resp = await complete(mk(ok(body)), REQ, "m")
    assert (resp.usage.input_tokens, resp.usage.output_tokens, resp.usage.cache_read_tokens) == (100, 20, 64)


async def test_eof_without_done_after_finish_ok_and_model_fallback():
    body = sse({"choices": [{"delta": {"content": "a"}, "finish_reason": "stop"}]}, done=False)
    resp = await complete(mk(ok(body)), REQ, "requested")
    assert resp.text == "a" and resp.model == "requested"


async def test_invalid_and_empty_arguments():
    body = sse(
        delta(tool_calls=[{"index": 0, "id": "a", "function": {"name": "f", "arguments": '{"q": '}}]),
        delta(tool_calls=[{"index": 1, "id": "b", "function": {"name": "g"}}], finish="tool_calls"),
    )
    resp = await complete(mk(ok(body)), REQ, "m")
    assert resp.tool_calls[0].input == {"__invalid_json__": '{"q": '}
    assert resp.tool_calls[1].input == {}


async def test_throttle_retry_after():
    h = lambda r: httpx.Response(429, json={"error": {"message": "slow"}}, headers={"retry-after": "7"})  # noqa: E731
    with pytest.raises(ThrottleError) as ei:
        await events(mk(h))
    assert ei.value.retry_after == 7.0
    h2 = lambda r: httpx.Response(429, headers={"retry-after-ms": "1500"})  # noqa: E731
    with pytest.raises(ThrottleError) as ei:
        await events(mk(h2))
    assert ei.value.retry_after == 1.5


async def test_auth_error_does_not_leak_key():
    h = lambda r: httpx.Response(401, json={"error": {"message": f"bad key {KEY}"}})  # noqa: E731
    with pytest.raises(AuthError) as ei:
        await events(mk(h))
    assert KEY not in str(ei.value) and KEY not in repr(ei.value)
    assert "provider p" in str(ei.value)


async def test_5xx_and_4xx_and_transport():
    with pytest.raises(ProviderUnavailable):
        await events(mk(lambda r: httpx.Response(503, text="down")))
    with pytest.raises(ProviderError) as ei:
        await events(mk(lambda r: httpx.Response(400, json={"error": {"message": "x" * 500}})))
    assert not isinstance(ei.value, (AuthError, ThrottleError, ProviderUnavailable))
    assert len(str(ei.value)) < 400 and KEY not in str(ei.value)

    def boom(r):
        raise httpx.ConnectError("no route")

    with pytest.raises(ProviderUnavailable):
        await events(mk(boom))

    def slow(r):
        raise httpx.ReadTimeout("slow")

    with pytest.raises(ProviderUnavailable):
        await events(mk(slow))


async def test_in_stream_errors():
    body = sse(delta("a"), {"error": {"message": "slow down", "type": "rate_limit_error"}})
    with pytest.raises(ThrottleError):
        await events(mk(ok(body)))
    body = sse({"error": {"message": "m" * 1000, "code": "server_error"}})
    with pytest.raises(ProviderError) as ei:
        await events(mk(ok(body)))
    assert not isinstance(ei.value, ThrottleError) and len(str(ei.value)) <= 300


async def test_early_eof():
    with pytest.raises(ProviderUnavailable, match="ended early"):
        await events(mk(ok(b"")))
    with pytest.raises(ProviderUnavailable, match="ended early"):
        await events(mk(ok(sse(delta(None), done=False))))


async def test_list_models_shapes():
    def listing(payload):
        return mk(lambda r: httpx.Response(200, json=payload))

    assert await listing({"data": [{"id": "a"}, {"id": "b"}]}).list_models() == ["a", "b"]
    assert await listing([{"id": "a"}, "b"]).list_models() == ["a", "b"]
    assert await listing({"models": [{"name": "a"}, {"id": "b"}]}).list_models() == ["a", "b"]
    with pytest.raises(AuthError):
        await mk(lambda r: httpx.Response(401)).list_models()


def tc(index=None, id=None, name=None, args=None):
    d: dict = {}
    if index is not None:
        d["index"] = index
    if id is not None:
        d["id"] = id
    fn: dict = {}
    if name is not None:
        fn["name"] = name
    if args is not None:
        fn["arguments"] = args
    if fn:
        d["function"] = fn
    return d


TOOL = ToolSpec("f", "d", {"type": "object"})


async def test_tool_choice_none_sent_with_tools_only():
    seen: list = []

    def h(r: httpx.Request):
        seen.append(json.loads(r.content))
        return httpx.Response(200, content=sse(delta("ok", finish="stop")))

    p = mk(h)
    await events(p, ChatRequest(system="s", messages=[Message.user("q")], tools=[TOOL], tool_choice="none"))
    await events(p, ChatRequest(system="s", messages=[Message.user("q")], tools=[TOOL]))
    await events(p, ChatRequest(system="s", messages=[Message.user("q")], tool_choice="none"))
    assert seen[0]["tool_choice"] == "none"
    assert "tool_choice" not in seen[1] and "tool_choice" not in seen[2]


async def test_truncated_after_content_without_finish_raises():
    p = mk(ok(sse(delta("partial"), done=False)))
    with pytest.raises(ProviderUnavailable, match="stream ended early"):
        await events(p)
    p = mk(ok(sse(delta("partial"))))  # [DONE] but no finish_reason
    with pytest.raises(ProviderUnavailable, match="stream ended early"):
        await events(p)


async def test_missing_done_ok_when_finish_seen():
    evs = await events(mk(ok(sse(delta("ok", finish="stop"), done=False))))
    assert isinstance(evs[-1], Done)


async def test_tool_calls_without_index_are_separate():
    body = sse(
        delta(tool_calls=[tc(id="a", name="f", args='{"x":1}')]),
        delta(tool_calls=[tc(id="b", name="g", args='{"y":2}')]),
        delta(finish="tool_calls"),
    )
    evs = await events(mk(ok(body)))
    calls = evs[-1].response.tool_calls
    assert [(c.id, c.name, c.input) for c in calls] == [("a", "f", {"x": 1}), ("b", "g", {"y": 2})]


async def test_new_id_at_same_index_starts_new_call_and_continuation_follows():
    body = sse(
        delta(tool_calls=[tc(0, "a", "f", '{"x"')]),
        delta(tool_calls=[tc(0, "b", "g", '{"y"')]),
        delta(tool_calls=[tc(0, None, None, ":2}")]),
        delta(finish="tool_calls"),
    )
    calls = (await events(mk(ok(body))))[-1].response.tool_calls
    got = [(c.id, c.name, c.input) for c in calls]
    assert got == [("a", "f", {"__invalid_json__": '{"x"'}), ("b", "g", {"y": 2})]


async def test_repeated_full_name_not_duplicated():
    body = sse(
        delta(tool_calls=[tc(0, "a", "f", '{"x":')]),
        delta(tool_calls=[tc(0, None, "f", "1}")]),
        delta(finish="tool_calls"),
    )
    calls = (await events(mk(ok(body))))[-1].response.tool_calls
    assert calls[0].name == "f" and calls[0].input == {"x": 1}


async def test_insufficient_quota_is_auth_error():
    err = {"message": "You exceeded your quota", "type": "insufficient_quota", "code": "insufficient_quota"}
    body = {"error": err}
    p = mk(lambda r: httpx.Response(429, json=body))
    with pytest.raises(AuthError, match="quota exhausted for provider p"):
        await events(p)
    p = mk(lambda r: httpx.Response(429, json={"error": {"type": "rate_limit_exceeded"}}))
    with pytest.raises(ThrottleError):
        await events(p)


async def test_408_unavailable_and_404_model_not_found():
    p = mk(lambda r: httpx.Response(408, text="timeout"))
    with pytest.raises(ProviderUnavailable):
        await events(p)
    p = mk(lambda r: httpx.Response(404, json={"error": {"message": "no such route"}}))
    with pytest.raises(ProviderError) as ei:
        await events(p)
    assert ei.value.status == 404
    p = mk(lambda r: httpx.Response(400, json={"error": {"message": "The model `zz` does not exist"}}))
    with pytest.raises(ProviderError) as ei:
        await events(p)
    assert ei.value.status == 404


async def test_error_text_redacted():
    leak = "sk-proj-ABCDEFGHIJKLMNOPQRSTUV"
    p = mk(lambda r: httpx.Response(400, json={"error": {"message": f"invalid {leak}"}}))
    with pytest.raises(ProviderError) as ei:
        await events(p)
    assert leak not in str(ei.value) and "[REDACTED]" in str(ei.value)


async def test_response_too_large():
    big = "x" * 250_000
    with pytest.raises(ProviderError, match="response too large"):
        await events(mk(ok(sse(delta(big), delta(big), delta(finish="stop")))))
    args = "x" * 150_000
    body = sse(delta(tool_calls=[tc(0, "a", "f", args)]), delta(tool_calls=[tc(0, None, None, args)]))
    with pytest.raises(ProviderError, match="response too large"):
        await events(mk(ok(body)))


@pytest.mark.parametrize("kind", ["rate_limit_error", "server_error"])
async def test_in_stream_error_text_redacted(kind):
    leak = "sk-proj-ABCDEFGHIJKLMNOPQRSTUV"
    body = sse(delta("a"), {"error": {"message": f"bad key {leak}", "type": kind}})
    with pytest.raises(ProviderError) as ei:
        await events(mk(ok(body)))
    assert leak not in str(ei.value) and "[REDACTED]" in str(ei.value)
