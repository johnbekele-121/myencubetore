from __future__ import annotations

import json

import pytest
from mye_agents.llm.json_tools import JsonToolShim
from mye_agents.llm.provider import ProviderError
from mye_agents.llm.types import (
    ChatRequest,
    ChatResponse,
    Done,
    Message,
    TextBlock,
    TextDelta,
    ToolCall,
    ToolCallReady,
    ToolResult,
    ToolSpec,
    Usage,
)


class FakeInner:
    id = "fake"

    def __init__(self, replies: list[str], stop: str = "end_turn") -> None:
        self.replies = list(replies)
        self.requests: list[ChatRequest] = []
        self.stop = stop

    async def stream(self, req: ChatRequest, model: str):
        self.requests.append(req)
        text = self.replies.pop(0)
        mid = len(text) // 2
        yield TextDelta(text[:mid])
        yield TextDelta(text[mid:])
        yield Done(ChatResponse([TextBlock(text)], self.stop, Usage(10, 5), "m-inner"))  # type: ignore[arg-type]

    async def list_models(self) -> list[str]:
        return ["m"]


SEARCH = ToolSpec(
    "search",
    "Search things",
    {
        "type": "object",
        "properties": {"q": {"type": "string"}, "n": {"type": "integer"}},
        "required": ["q"],
        "additionalProperties": False,
    },
)
SCORE = ToolSpec("engine_score", "Score", {"type": "object"})


def req(*msgs: Message, tools=(SEARCH, SCORE), system="SYS") -> ChatRequest:
    return ChatRequest(system=system, messages=list(msgs) or [Message.user("hi")], tools=list(tools))


async def run(shim, r):
    return [e async for e in shim.stream(r, "m")]


async def test_passthrough_without_tools():
    inner = FakeInner(["plain"])
    r = req(tools=())
    evs = await run(JsonToolShim(inner), r)
    assert inner.requests == [r]
    assert [type(e) for e in evs] == [TextDelta, TextDelta, Done]


async def test_system_prompt_catalog_and_contract():
    inner = FakeInner(['{"final":"ok"}'])
    await run(JsonToolShim(inner), req())
    inner_req = inner.requests[0]
    assert inner_req.tools == []
    assert inner_req.system.startswith("SYS")
    assert "## Tools" in inner_req.system
    assert '{"tool_calls":[{"name":"<tool>","input":{...}}]}' in inner_req.system
    assert '{"final":' in inner_req.system
    assert json.dumps(
        {"name": "search", "description": "Search things", "input_schema": SEARCH.input_schema},
        separators=(",", ":"),
    ) in inner_req.system
    assert '"name":"engine_score"' in inner_req.system


async def test_final_answer():
    evs = await run(JsonToolShim(FakeInner(['{"final":"done here"}'])), req())
    assert evs[0] == TextDelta("done here")
    done = evs[-1]
    assert isinstance(done, Done)
    assert done.response.stop_reason == "end_turn"
    assert done.response.content == [TextBlock("done here")]
    assert done.response.model == "m-inner"


async def test_single_tool_call():
    evs = await run(JsonToolShim(FakeInner(['{"tool_calls":[{"name":"search","input":{"q":"x"}}]}'])), req())
    assert evs[0] == ToolCallReady(ToolCall("json_0", "search", {"q": "x"}))
    done = evs[-1]
    assert isinstance(done, Done)
    assert done.response.stop_reason == "tool_use"
    assert done.response.tool_calls == [ToolCall("json_0", "search", {"q": "x"})]


async def test_multiple_tool_calls():
    reply = '{"tool_calls":[{"name":"search","input":{"q":"a"}},{"name":"engine_score","input":{}}]}'
    evs = await run(JsonToolShim(FakeInner([reply])), req())
    ready = [e for e in evs if isinstance(e, ToolCallReady)]
    assert [r.call.id for r in ready] == ["json_0", "json_1"]
    assert [r.call.name for r in ready] == ["search", "engine_score"]


async def test_fenced_json_and_prose_tolerated():
    r1 = 'Sure!\n```json\n{"final":"fenced"}\n```\nthanks'
    evs = await run(JsonToolShim(FakeInner([r1])), req())
    assert evs[0] == TextDelta("fenced")
    evs = await run(JsonToolShim(FakeInner(['```\n{"final":"plain fence"}\n```'])), req())
    assert evs[0] == TextDelta("plain fence")


async def test_braces_inside_strings():
    reply = 'lead {"final":"use } and { and \\" quotes {x}"} trailing }'
    evs = await run(JsonToolShim(FakeInner([reply])), req())
    assert evs[0] == TextDelta('use } and { and " quotes {x}')


async def test_schema_invalid_then_repair_and_usage_summed():
    bad = '{"tool_calls":[{"name":"search","input":{"n":"x"}}]}'
    good = '{"tool_calls":[{"name":"search","input":{"q":"ok"}}]}'
    inner = FakeInner([bad, good])
    evs = await run(JsonToolShim(inner), req())
    assert len(inner.requests) == 2
    msgs = inner.requests[1].messages
    assert msgs[-2].role == "assistant"
    assert msgs[-2].content == [TextBlock(bad)]
    assert msgs[-1].role == "user"
    text = msgs[-1].content[0].text  # type: ignore[union-attr]
    assert text.startswith("Your reply was not valid: ")
    assert text.endswith("Reply again with only the JSON object.")
    assert "search" in text
    done = evs[-1]
    assert isinstance(done, Done)
    assert done.response.usage == Usage(20, 10)
    assert done.response.tool_calls[0].input == {"q": "ok"}


async def test_unknown_tool_repairs():
    inner = FakeInner(['{"tool_calls":[{"name":"nope","input":{}}]}', '{"final":"ok"}'])
    evs = await run(JsonToolShim(inner), req())
    text = inner.requests[1].messages[-1].content[0].text  # type: ignore[union-attr]
    assert "unknown tool 'nope'" in text
    assert evs[0] == TextDelta("ok")


async def test_exhausted_repairs_raises():
    inner = FakeInner(["not json", "still not", "nope"])
    with pytest.raises(ProviderError, match="after 2 repairs"):
        await run(JsonToolShim(inner, max_repairs=2), req())
    assert len(inner.requests) == 3


async def test_max_tokens_counts_as_invalid():
    inner = FakeInner(['{"final":"cut'], stop="max_tokens")
    with pytest.raises(ProviderError):
        await run(JsonToolShim(inner, max_repairs=0), req())


async def test_history_translation_and_unique_ids():
    history = [
        Message.user("go"),
        Message("assistant", [TextBlock("thinking"), ToolCall("json_0", "search", {"q": "a"})]),
        Message("user", [ToolResult("json_0", '{"hits":1}'), ToolResult("zzz", "boom", is_error=True)]),
    ]
    inner = FakeInner(['{"tool_calls":[{"name":"search","input":{"q":"b"}}]}'])
    evs = await run(JsonToolShim(inner), req(*history))
    sent = inner.requests[0].messages
    assert sent[0].content == [TextBlock("go")]
    a = sent[1].content[0].text  # type: ignore[union-attr]
    assert a.startswith("thinking")
    assert '{"tool_calls": [{"name": "search", "input": {"q": "a"}}]}' in a
    u = sent[2].content[0].text  # type: ignore[union-attr]
    assert 'Tool result for search (json_0): {"hits":1}' in u
    assert "Tool error for unknown (zzz): boom" in u
    assert all(not isinstance(b, (ToolCall, ToolResult)) for m in sent for b in m.content)
    ready = [e for e in evs if isinstance(e, ToolCallReady)]
    assert ready[0].call.id == "json_1"


def history() -> list[Message]:
    return [
        Message.user("find"),
        Message("assistant", [TextBlock(""), ToolCall("c1", "search", {"q": "x"})]),
        Message("user", [ToolResult("c1", '{"hits":1}')]),
    ]


def has_native(r: ChatRequest) -> bool:
    return any(isinstance(b, ToolCall | ToolResult) for m in r.messages for b in m.content)


async def test_tool_choice_none_plain_text_final():
    inner = FakeInner(["The answer."])
    r = req(*history())
    r.tool_choice = "none"
    evs = await run(JsonToolShim(inner), r)
    ir = inner.requests[0]
    assert ir.tools == [] and not has_native(ir)
    assert "## Tools" not in ir.system and "engine_score" not in ir.system
    assert ir.system.startswith("SYS") and "plain-text" in ir.system
    assert "Tool result for search (c1)" in json.dumps([m.content[0].text for m in ir.messages])
    assert [type(e) for e in evs] == [TextDelta, TextDelta, Done]
    assert "".join(e.text for e in evs[:-1]) == "The answer."
    assert evs[-1].response.stop_reason == "end_turn" and evs[-1].response.text == "The answer."
    assert evs[-1].response.usage.input_tokens == 10


async def test_empty_tools_with_tool_history_translated():
    inner = FakeInner(["fine"])
    await run(JsonToolShim(inner), req(*history(), tools=()))
    assert not has_native(inner.requests[0]) and inner.requests[0].tools == []


async def test_translated_history_never_has_empty_messages_and_merges():
    inner = FakeInner(["fine"])
    msgs = [
        Message.user("a"),
        Message("assistant", [TextBlock("")]),
        Message.user("b"),
    ]
    r = req(*msgs)
    r.tool_choice = "none"
    await run(JsonToolShim(inner), r)
    out = inner.requests[0].messages
    assert all(m.content and m.content[0].text for m in out)
    assert len(out) == 1 and out[0].content[0].text == "a\n\nb"


def test_parse_fences_only_at_edges():
    from mye_agents.llm.json_tools import _first_json_object, _parse

    tools = {"search": SEARCH}
    res, _ = _parse('```json\n{"final":"use ```json blocks"}\n```', tools)
    assert res == "use ```json blocks"
    res, _ = _parse('```\n{"final":"x"}```', tools)
    assert res == "x"
    assert _first_json_object('{ oops {"final":"y"}') == '{"final":"y"}'
    res, _ = _parse('note { stray\n{"final":"z"}', tools)
    assert res == "z"
