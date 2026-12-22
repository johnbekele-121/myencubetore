from __future__ import annotations

import dataclasses
import json

import pytest
from mye_agents.agent import AgentInputs, AgentLoop
from mye_agents.fakes import (
    FakeFetcher,
    FakeGraph,
    FakeProvider,
    FakeReports,
    FakeSearch,
    fake_engine,
    offline_scripts,
)
from mye_agents.llm.types import Done, TextBlock, ToolResult
from mye_agents.personas import get
from mye_agents.router import BudgetExceeded
from mye_agents.tools.registry import ToolContext
from mye_kit.engine import EngineClient, LocalTransport
from mye_kit.events import LocalBus


class FakeRouter:
    def __init__(self, provider: FakeProvider) -> None:
        self.provider = provider

    async def stream(self, tier, req, *, user_id, run_id, agent_id=""):
        async for ev in self.provider.stream(req, "fake-model"):
            yield ev


class RaisingRouter:
    def __init__(self, exc: Exception) -> None:
        self.exc = exc

    async def stream(self, tier, req, *, user_id, run_id, agent_id=""):
        raise self.exc
        yield  # pragma: no cover


@pytest.fixture
def bus():
    return LocalBus()


def make_ctx(bus, persona_id="market"):
    return ToolContext(
        run_id="r_1", idea_id="idea-one", user_id="u_example", persona_id=persona_id, base_version=1,
        publisher=bus, engine=EngineClient(LocalTransport(fake_engine())),
        search=FakeSearch(), fetcher=FakeFetcher(), reports=FakeReports({"sources": []}), graph=FakeGraph())


def inputs(**kw):
    base = dict(run_id="r_1", idea_id="idea-one", user_id="u_example", raw_idea="A generic example idea",
                scenario={"market": "PL", "funding": "bootstrapped"}, base_version=1)
    base.update(kw)
    return AgentInputs(**base)


def capped(persona_id: str, n: int):
    p = get(persona_id)
    return dataclasses.replace(p, spec=p.spec.model_copy(update={"max_tool_calls": n}))


def types(bus):
    return [e["type"] for e in bus.events]


async def test_full_offline_run(bus):
    prov = FakeProvider(offline_scripts())
    persona = get("market")
    ctx = make_ctx(bus)
    res = await AgentLoop(FakeRouter(prov), bus).run(persona, inputs(), ctx)
    assert res.ok and res.error is None
    assert res.patches and res.patches is ctx.patches
    assert "summary" in res.dossier
    assert res.tool_calls == 2
    assert res.usage.input_tokens == 300 and res.usage.output_tokens == 150
    assert res.duration_ms >= 0
    t = types(bus)
    assert t[0] == "agent.started" and t[-1] == "agent.done"
    assert bus.events[-1]["ok"] is True
    calls = [e for e in bus.events if e["type"] == "tool.call"]
    results = [e for e in bus.events if e["type"] == "tool.result"]
    assert [c["callId"] for c in calls] == [r["callId"] for r in results]
    assert all(r["ok"] for r in results)
    assert prov.requests[0].tags == {"persona": "market", "run": "r_1"}
    assert prov.requests[0].system == persona.prompt


async def test_text_delta_batching(bus):
    text = "abcdefghij" * 60
    prov = FakeProvider({"market": [{"text": text}]}, chunk_chars=5)
    await AgentLoop(FakeRouter(prov), bus, text_flush_ms=10_000, text_flush_chars=100).run(
        get("market"), inputs(), make_ctx(bus))
    deltas = [e["text"] for e in bus.of_type("text.delta")]
    assert "".join(deltas) == text
    assert len(deltas) < len(text) // 5
    assert len(deltas) == 6


async def test_max_tool_calls_forces_final_turn(bus):
    prov = FakeProvider({"market": [{"tool_calls": [{"name": "report_read", "input": {"section": "all"}}]}]})
    persona = capped("market", 2)
    res = await AgentLoop(FakeRouter(prov), bus).run(persona, inputs(), make_ctx(bus))
    assert res.ok and res.tool_calls == 2
    assert len(prov.requests) == 3
    assert prov.requests[0].tools and prov.requests[1].tools
    assert prov.requests[2].tools == []
    last = prov.requests[2].messages[-1]
    assert any(isinstance(b, TextBlock) and "summary" in b.text for b in last.content)
    assert len(bus.of_type("tool.call")) == 2


async def test_concurrent_calls_preserve_order(bus):
    step = {"tool_calls": [{"name": "report_read", "input": {"section": "all"}},
                           {"name": "web_search", "input": {}}]}
    prov = FakeProvider({"market": [step, {"text": "done"}]})
    res = await AgentLoop(FakeRouter(prov), bus).run(get("market"), inputs(), make_ctx(bus))
    assert res.ok and res.tool_calls == 2
    msg = prov.requests[1].messages[-1]
    rs = [b for b in msg.content if isinstance(b, ToolResult)]
    assert [r.call_id for r in rs] == ["fake_market_0_0", "fake_market_0_1"]
    assert [r.is_error for r in rs] == [False, True]


async def test_tool_error_surfaced(bus):
    prov = FakeProvider({"market": [{"tool_calls": [{"name": "web_search", "input": {}}]}, {"text": "done"}]})
    res = await AgentLoop(FakeRouter(prov), bus).run(get("market"), inputs(), make_ctx(bus))
    assert res.ok
    rs = [b for b in prov.requests[1].messages[-1].content if isinstance(b, ToolResult)]
    assert rs[0].is_error and "query" in rs[0].content
    assert [e["ok"] for e in bus.of_type("tool.result")] == [False]


async def test_unexpected_tool_exception_is_generic(bus):
    class Boom:
        def read(self, idea_id):
            raise ValueError("secret detail sk-ant-abc")

    ctx = make_ctx(bus)
    ctx.reports = Boom()
    prov = FakeProvider({"market": [{"tool_calls": [{"name": "report_read", "input": {"section": "all"}}]},
                                    {"text": "done"}]})
    await AgentLoop(FakeRouter(prov), bus).run(get("market"), inputs(), ctx)
    r = next(b for b in prov.requests[1].messages[-1].content if isinstance(b, ToolResult))
    assert r.is_error and r.content == "internal tool error: ValueError"


async def test_tool_output_truncated(bus):
    ctx = make_ctx(bus)
    ctx.reports = FakeReports({"sources": [], "blob": "x" * 50_000})
    prov = FakeProvider({"market": [{"tool_calls": [{"name": "report_read", "input": {"section": "all"}}]},
                                    {"text": "done"}]})
    await AgentLoop(FakeRouter(prov), bus).run(get("market"), inputs(), ctx)
    r = next(b for b in prov.requests[1].messages[-1].content if isinstance(b, ToolResult))
    assert len(r.content) <= 20_000


async def test_provider_exception_returns_not_ok(bus):
    res = await AgentLoop(RaisingRouter(TimeoutError("slow upstream")), bus).run(
        get("market"), inputs(), make_ctx(bus))
    assert not res.ok and res.error == "TimeoutError: slow upstream"
    assert types(bus) == ["agent.started", "agent.done"]
    done = bus.events[-1]
    assert done["ok"] is False and done["error"].startswith("TimeoutError")


async def test_error_message_truncated(bus):
    res = await AgentLoop(RaisingRouter(RuntimeError("x" * 1000)), bus).run(
        get("market"), inputs(), make_ctx(bus))
    assert len(res.error) <= len("RuntimeError: ") + 300


async def test_budget_exceeded_reraised(bus):
    with pytest.raises(BudgetExceeded):
        loop = AgentLoop(RaisingRouter(BudgetExceeded("over")), bus)
        await loop.run(get("market"), inputs(), make_ctx(bus))
    assert types(bus)[-1] == "agent.done"
    assert bus.events[-1]["ok"] is False


async def test_secret_args_masked_in_summary(bus):
    secret = "sk-ant-api03-SUPERSECRETVALUE"  # noqa: S105
    prov = FakeProvider({"market": [
        {"tool_calls": [{"name": "web_search", "input": {"query": "q", "api_key": secret,
                                                        "nested": {"authToken": secret}}}]},
        {"text": "done"}]})
    await AgentLoop(FakeRouter(prov), bus).run(get("market"), inputs(), make_ctx(bus))
    summary = bus.of_type("tool.call")[0]["summary"]
    assert summary.startswith("web_search ")
    assert "SUPERSECRET" not in summary and "sk-ant" not in summary
    assert '"api_key":"***"' in summary and '"authToken":"***"' in summary
    assert len(summary) <= 200
    json.dumps(bus.events)


async def test_summary_capped_at_200(bus):
    prov = FakeProvider({"market": [
        {"tool_calls": [{"name": "web_search", "input": {"query": "q" * 500}}]}, {"text": "done"}]})
    await AgentLoop(FakeRouter(prov), bus).run(get("market"), inputs(), make_ctx(bus))
    assert len(bus.of_type("tool.call")[0]["summary"]) == 200


async def test_reads_only_listed_dossiers(bus):
    prov = FakeProvider({"market": [{"text": "ok"}]})
    dossiers = {"intake": "INTAKE-TEXT", "finance": "FINANCE-TEXT"}
    await AgentLoop(FakeRouter(prov), bus).run(get("market"), inputs(dossiers=dossiers), make_ctx(bus))
    first = prov.requests[0].messages[0].content[0].text
    assert "## intake dossier\nINTAKE-TEXT" in first
    assert "FINANCE-TEXT" not in first
    assert "A generic example idea" in first and "PL" in first and "bootstrapped" in first


async def test_missing_done_is_failure(bus):
    class NoDone:
        async def stream(self, tier, req, *, user_id, run_id, agent_id=""):
            return
            yield

    res = await AgentLoop(NoDone(), bus).run(get("market"), inputs(), make_ctx(bus))
    assert not res.ok and "RuntimeError" in res.error
    assert Done  # imported for type parity
