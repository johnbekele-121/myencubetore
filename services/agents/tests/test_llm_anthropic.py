from __future__ import annotations

import json
from typing import Any

import httpx
import pytest
from mye_agents.llm.anthropic import AnthropicProvider
from mye_agents.llm.config import ProviderConfig, Secret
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

KEY = "sk-ant-test-0000000000"


def sse(*events: tuple[str, dict[str, Any]]) -> bytes:
    out = []
    for name, data in events:
        out.append(f"event: {name}\ndata: {json.dumps(data)}\n\n")
    return "".join(out).encode()


def start(**usage: int) -> tuple[str, dict[str, Any]]:
    u = {"input_tokens": 10, "output_tokens": 1, **usage}
    return "message_start", {
        "type": "message_start",
        "message": {"id": "m1", "model": "claude-x", "usage": u},
    }


def text_start(i: int = 0) -> tuple[str, dict[str, Any]]:
    return "content_block_start", {
        "type": "content_block_start",
        "index": i,
        "content_block": {"type": "text", "text": ""},
    }


def text_delta(t: str, i: int = 0) -> tuple[str, dict[str, Any]]:
    return "content_block_delta", {
        "type": "content_block_delta",
        "index": i,
        "delta": {"type": "text_delta", "text": t},
    }


def tool_start(i: int, id_: str, name: str) -> tuple[str, dict[str, Any]]:
    return "content_block_start", {
        "type": "content_block_start",
        "index": i,
        "content_block": {"type": "tool_use", "id": id_, "name": name, "input": {}},
    }


def json_delta(i: int, s: str) -> tuple[str, dict[str, Any]]:
    return "content_block_delta", {
        "type": "content_block_delta",
        "index": i,
        "delta": {"type": "input_json_delta", "partial_json": s},
    }


def stop(i: int) -> tuple[str, dict[str, Any]]:
    return "content_block_stop", {"type": "content_block_stop", "index": i}


def mdelta(reason: str, out: int = 5) -> tuple[str, dict[str, Any]]:
    return "message_delta", {
        "type": "message_delta",
        "delta": {"stop_reason": reason},
        "usage": {"output_tokens": out},
    }


END = ("message_stop", {"type": "message_stop"})
PING = ("ping", {"type": "ping"})


def cfg(base: str = "https://api.example.com", headers: dict[str, str] | None = None) -> ProviderConfig:
    return ProviderConfig(
        id="anthropic",
        protocol="anthropic",
        base_url=base,
        api_key=Secret(KEY),
        models={},
        headers=headers or {},
    )


class Rec:
    def __init__(self, handler: Any) -> None:
        self.requests: list[httpx.Request] = []
        self.handler = handler

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        return self.handler(request)


def make(handler: Any, base: str = "https://api.example.com", headers: dict[str, str] | None = None):
    rec = Rec(handler)
    client = httpx.AsyncClient(transport=httpx.MockTransport(rec))
    return AnthropicProvider(cfg(base, headers), client), rec


def ok(body: bytes):
    return lambda r: httpx.Response(200, content=body, headers={"content-type": "text/event-stream"})


def simple_req(**kw: Any) -> ChatRequest:
    return ChatRequest(system="sys", messages=[Message.user("hi")], **kw)


async def collect(p: AnthropicProvider, req: ChatRequest | None = None) -> list[Any]:
    return [e async for e in p.stream(req or simple_req(), "claude-x")]


async def test_request_mapping_and_cache_control() -> None:
    p, rec = make(ok(sse(start(), mdelta("end_turn"), END)), headers={"x-extra": "1"})
    req = ChatRequest(
        system="sys",
        messages=[
            Message.user("hello"),
            Message("assistant", [TextBlock("ok"), ToolCall("t1", "engine_score", {"a": 1})]),
            Message("user", [ToolResult("t1", '{"x":1}', False), ToolResult("t2", "boom", True)]),
        ],
        tools=[ToolSpec("a", "da", {"type": "object"}), ToolSpec("b", "db", {"type": "object"})],
        temperature=0.2,
        max_tokens=77,
        tags={"persona": "market"},
    )
    await collect(p, req)
    r = rec.requests[0]
    assert str(r.url) == "https://api.example.com/v1/messages"
    assert r.headers["x-api-key"] == KEY
    assert r.headers["anthropic-version"] == "2023-06-01"
    assert r.headers["accept"] == "text/event-stream"
    assert r.headers["x-extra"] == "1"
    body = json.loads(r.content)
    assert body["model"] == "claude-x" and body["stream"] is True
    assert body["max_tokens"] == 77 and body["temperature"] == 0.2
    assert body["system"] == [{"type": "text", "text": "sys", "cache_control": {"type": "ephemeral"}}]
    assert "cache_control" not in body["tools"][0]
    assert body["tools"][1] == {
        "name": "b",
        "description": "db",
        "input_schema": {"type": "object"},
        "cache_control": {"type": "ephemeral"},
    }
    assert body["messages"][1]["content"] == [
        {"type": "text", "text": "ok"},
        {"type": "tool_use", "id": "t1", "name": "engine_score", "input": {"a": 1}},
    ]
    assert body["messages"][2]["content"] == [
        {"type": "tool_result", "tool_use_id": "t1", "content": '{"x":1}', "is_error": False},
        {"type": "tool_result", "tool_use_id": "t2", "content": "boom", "is_error": True},
    ]


async def test_tags_never_sent_and_no_cache_when_disabled() -> None:
    p, rec = make(ok(sse(start(), mdelta("end_turn"), END)))
    await collect(p, simple_req(tags={"secret-tag": "zzz-unique"}, cache_prefix=False))
    raw = rec.requests[0].content.decode()
    assert "zzz-unique" not in raw and "secret-tag" not in raw and "tags" not in json.loads(raw)
    body = json.loads(raw)
    assert body["system"] == [{"type": "text", "text": "sys"}]
    assert "temperature" not in body and "tools" not in body


async def test_empty_system_omitted_and_v1_base_not_doubled() -> None:
    p, rec = make(ok(sse(start(), mdelta("end_turn"), END)), base="https://proxy.local/v1/")
    await collect(p, ChatRequest(system="", messages=[Message.user("x")]))
    assert str(rec.requests[0].url) == "https://proxy.local/v1/messages"
    assert "system" not in json.loads(rec.requests[0].content)


async def test_text_streaming() -> None:
    body = sse(
        start(),
        PING,
        text_start(),
        text_delta("Hel"),
        PING,
        text_delta("lo"),
        stop(0),
        mdelta("end_turn", 7),
        END,
    )
    p, _ = make(ok(body))
    evs = await collect(p)
    assert [e.text for e in evs if isinstance(e, TextDelta)] == ["Hel", "lo"]
    done = evs[-1]
    assert isinstance(done, Done)
    assert done.response.text == "Hello"
    assert done.response.stop_reason == "end_turn"
    assert done.response.model == "claude-x"
    assert done.response.usage.input_tokens == 10 and done.response.usage.output_tokens == 7


async def test_tool_use_split_json() -> None:
    body = sse(
        start(),
        tool_start(0, "tu_1", "engine_score"),
        json_delta(0, '{"idea": '),
        json_delta(0, '"abc", "n"'),
        json_delta(0, ": 3}"),
        stop(0),
        mdelta("tool_use"),
        END,
    )
    p, _ = make(ok(body))
    evs = await collect(p)
    ready = [e for e in evs if isinstance(e, ToolCallReady)]
    assert len(ready) == 1
    assert ready[0].call == ToolCall("tu_1", "engine_score", {"idea": "abc", "n": 3})
    assert evs[-1].response.stop_reason == "tool_use"
    assert evs[-1].response.tool_calls == [ready[0].call]


async def test_tool_use_empty_and_invalid_json() -> None:
    body = sse(
        start(),
        tool_start(0, "a", "noargs"),
        stop(0),
        tool_start(1, "b", "bad"),
        json_delta(1, '{"x": '),
        stop(1),
        mdelta("tool_use"),
        END,
    )
    p, _ = make(ok(body))
    calls = (await collect(p))[-1].response.tool_calls
    assert calls[0].input == {}
    assert calls[1].input == {"__invalid_json__": '{"x": '}


async def test_mixed_text_and_two_tools_in_order() -> None:
    body = sse(
        start(),
        text_start(0),
        text_delta("thinking", 0),
        stop(0),
        tool_start(1, "t1", "one"),
        json_delta(1, '{"a":1}'),
        stop(1),
        tool_start(2, "t2", "two"),
        json_delta(2, '{"b":'),
        json_delta(2, "2}"),
        stop(2),
        mdelta("tool_use"),
        END,
    )
    p, _ = make(ok(body))
    resp = await complete(p, simple_req(), "claude-x")
    assert [type(b).__name__ for b in resp.content] == ["TextBlock", "ToolCall", "ToolCall"]
    assert resp.content[1].input == {"a": 1} and resp.content[2].input == {"b": 2}


async def test_thinking_blocks_ignored() -> None:
    body = sse(
        start(),
        (
            "content_block_start",
            {
                "type": "content_block_start",
                "index": 0,
                "content_block": {"type": "thinking", "thinking": ""},
            },
        ),
        (
            "content_block_delta",
            {
                "type": "content_block_delta",
                "index": 0,
                "delta": {"type": "thinking_delta", "thinking": "hm"},
            },
        ),
        stop(0),
        text_start(1),
        text_delta("hi", 1),
        stop(1),
        mdelta("end_turn"),
        END,
    )
    p, _ = make(ok(body))
    resp = await complete(p, simple_req(), "claude-x")
    assert resp.content == [TextBlock("hi")]


async def test_usage_with_cache_tokens() -> None:
    body = sse(
        start(input_tokens=12, cache_read_input_tokens=100, cache_creation_input_tokens=30),
        mdelta("end_turn", 42),
        END,
    )
    p, _ = make(ok(body))
    u = (await collect(p))[-1].response.usage
    assert (u.input_tokens, u.output_tokens, u.cache_read_tokens, u.cache_write_tokens) == (142, 42, 100, 30)


@pytest.mark.parametrize(
    ("wire", "neutral"),
    [
        ("end_turn", "end_turn"),
        ("stop_sequence", "end_turn"),
        ("pause_turn", "end_turn"),
        ("refusal", "end_turn"),
        ("tool_use", "tool_use"),
        ("max_tokens", "max_tokens"),
    ],
)
async def test_stop_reasons(wire: str, neutral: str) -> None:
    p, _ = make(ok(sse(start(), mdelta(wire), END)))
    assert (await collect(p))[-1].response.stop_reason == neutral


async def test_429_retry_after() -> None:
    p, _ = make(
        lambda r: httpx.Response(
            429, json={"error": {"type": "rate_limit_error", "message": "slow"}}, headers={"retry-after": "7"}
        )
    )
    with pytest.raises(ThrottleError) as ei:
        await collect(p)
    assert ei.value.retry_after == 7.0 and ei.value.status == 429


async def test_429_non_numeric_retry_after() -> None:
    p, _ = make(lambda r: httpx.Response(429, json={}, headers={"retry-after": "Wed, 21 Oct"}))
    with pytest.raises(ThrottleError) as ei:
        await collect(p)
    assert ei.value.retry_after is None


async def test_529_overloaded() -> None:
    p, _ = make(
        lambda r: httpx.Response(529, json={"error": {"type": "overloaded_error", "message": "busy"}})
    )
    with pytest.raises(ThrottleError) as ei:
        await collect(p)
    assert ei.value.status == 529


@pytest.mark.parametrize("status", [401, 403])
async def test_auth_error_hides_key(status: int) -> None:
    p, _ = make(lambda r: httpx.Response(status, json={"error": {"message": f"bad key {KEY}"}}))
    with pytest.raises(AuthError) as ei:
        await collect(p)
    assert "authentication failed for provider anthropic" in str(ei.value)
    assert KEY not in str(ei.value) and "sk-ant" not in repr(ei.value)


async def test_5xx_unavailable() -> None:
    p, _ = make(lambda r: httpx.Response(503, text="down"))
    with pytest.raises(ProviderUnavailable):
        await collect(p)


async def test_400_message_surfaced_and_truncated() -> None:
    p, _ = make(
        lambda r: httpx.Response(400, json={"error": {"type": "invalid_request_error", "message": "x" * 500}})
    )
    with pytest.raises(ProviderError) as ei:
        await collect(p)
    assert not isinstance(ei.value, (ThrottleError, AuthError, ProviderUnavailable))
    assert str(ei.value) == "x" * 300

    p, _ = make(lambda r: httpx.Response(400, json={"error": {"message": "max_tokens too large"}}))
    with pytest.raises(ProviderError, match="max_tokens too large"):
        await collect(p)


async def test_error_event_midstream() -> None:
    body = sse(
        start(),
        text_start(),
        text_delta("a"),
        ("error", {"type": "error", "error": {"type": "overloaded_error", "message": "Overloaded"}}),
    )
    p, _ = make(ok(body))
    with pytest.raises(ThrottleError):
        await collect(p)

    body = sse(start(), ("error", {"type": "error", "error": {"type": "api_error", "message": "oops"}}))
    p, _ = make(ok(body))
    with pytest.raises(ProviderError, match="oops") as ei:
        await collect(p)
    assert not isinstance(ei.value, ThrottleError)


async def test_early_eof() -> None:
    p, _ = make(ok(sse(start(), text_start(), text_delta("a"))))
    with pytest.raises(ProviderUnavailable, match="stream ended early"):
        await collect(p)


async def test_transport_errors() -> None:
    def boom(r: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("nope", request=r)

    p, _ = make(boom)
    with pytest.raises(ProviderUnavailable):
        await collect(p)

    def slow(r: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("slow", request=r)

    p, _ = make(slow)
    with pytest.raises(ProviderUnavailable):
        await collect(p)


async def test_list_models_pagination() -> None:
    def handler(r: httpx.Request) -> httpx.Response:
        assert r.url.path == "/v1/models"
        assert r.url.params["limit"] == "100"
        assert r.headers["x-api-key"] == KEY
        if "after_id" not in r.url.params:
            return httpx.Response(
                200, json={"data": [{"id": "m1"}, {"id": "m2"}], "has_more": True, "last_id": "m2"}
            )
        assert r.url.params["after_id"] == "m2"
        return httpx.Response(200, json={"data": [{"id": "m3"}], "has_more": False, "last_id": "m3"})

    p, rec = make(handler)
    assert await p.list_models() == ["m1", "m2", "m3"]
    assert len(rec.requests) == 2


async def test_list_models_page_cap() -> None:
    p, rec = make(
        lambda r: httpx.Response(200, json={"data": [{"id": "x"}], "has_more": True, "last_id": "x"})
    )
    assert len(await p.list_models()) == 5
    assert len(rec.requests) == 5


async def test_list_models_auth_error() -> None:
    p, _ = make(lambda r: httpx.Response(401, json={}))
    with pytest.raises(AuthError):
        await p.list_models()


async def test_tool_choice_none_sent_only_with_tools() -> None:
    p, rec = make(ok(sse(start(), mdelta("end_turn"), END)))
    tool = ToolSpec("f", "d", {"type": "object"})
    await collect(p, simple_req(tools=[tool], tool_choice="none"))
    assert json.loads(rec.requests[0].content)["tool_choice"] == {"type": "none"}
    await collect(p, simple_req(tools=[tool]))
    assert "tool_choice" not in json.loads(rec.requests[1].content)
    await collect(p, simple_req(tool_choice="none"))
    assert "tool_choice" not in json.loads(rec.requests[2].content)


async def test_empty_text_blocks_dropped_in_request_and_response() -> None:
    body = sse(start(), text_start(0), stop(0), text_start(1), text_delta("hi", 1), stop(1),
               mdelta("end_turn"), END)
    p, rec = make(ok(body))
    req = ChatRequest(
        system="s",
        messages=[Message.user("q"), Message("assistant", [TextBlock(""), ToolCall("c", "f", {})])],
    )
    evs = await collect(p, req)
    sent = json.loads(rec.requests[0].content)["messages"][1]["content"]
    assert [b["type"] for b in sent] == ["tool_use"]
    assert evs[-1].response.content == [TextBlock("hi")]


async def test_timeout_passed_to_request() -> None:
    p, rec = make(ok(sse(start(), mdelta("end_turn"), END)))
    p.cfg = ProviderConfig(id="a", protocol="anthropic", base_url="https://x", api_key=Secret(KEY),
                           models={}, timeout_s=7.0)
    await collect(p)
    assert rec.requests[0].extensions["timeout"]["read"] == 7.0


@pytest.mark.parametrize("status", [408])
async def test_408_is_unavailable(status: int) -> None:
    p, _ = make(lambda r: httpx.Response(status, json={"error": {"message": "slow"}}))
    with pytest.raises(ProviderUnavailable):
        await collect(p)


async def test_model_not_found_marks_404_and_message_redacted() -> None:
    p, _ = make(lambda r: httpx.Response(404, json={"error": {"message": "model: foo not found"}}))
    with pytest.raises(ProviderError) as ei:
        await collect(p)
    assert ei.value.status == 404
    p, _ = make(lambda r: httpx.Response(400, json={"error": {"message": "The model `x` does not exist"}}))
    with pytest.raises(ProviderError) as ei:
        await collect(p)
    assert ei.value.status == 404
    leak = "sk-ant-api03-abcdefghijklmnop"
    p, _ = make(lambda r: httpx.Response(400, json={"error": {"message": f"bad key {leak}"}}))
    with pytest.raises(ProviderError) as ei:
        await collect(p)
    assert leak not in str(ei.value) and "[REDACTED]" in str(ei.value)


async def test_response_too_large() -> None:
    big = "x" * 250_000
    body = sse(start(), text_start(0), text_delta(big), text_delta(big), stop(0), END)
    p, _ = make(ok(body))
    with pytest.raises(ProviderError, match="response too large"):
        await collect(p)
    body = sse(start(), tool_start(0, "c", "f"), json_delta(0, "x" * 150_000), json_delta(0, "x" * 60_000),
               stop(0), END)
    p, _ = make(ok(body))
    with pytest.raises(ProviderError, match="response too large"):
        await collect(p)


async def test_provider_error_text_redacted_in_stream_and_throttle():
    leak = "sk-ant-api03-ABCDEFGHIJKLMNOP"
    body = sse(("error", {"type": "error", "error": {"type": "api_error", "message": f"key {leak} bad"}}))
    p, _ = make(ok(body))
    with pytest.raises(ProviderError) as ei:
        await collect(p)
    assert leak not in str(ei.value) and "[REDACTED]" in str(ei.value)
    p, _ = make(lambda r: httpx.Response(
        429, json={"type": "error", "error": {"type": "rate_limit_error", "message": f"slow {leak}"}}))
    with pytest.raises(ThrottleError) as ei:
        await collect(p)
    assert leak not in str(ei.value)
