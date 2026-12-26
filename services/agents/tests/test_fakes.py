from __future__ import annotations

from mye_agents.fakes import FakeProvider, _resolve, offline_scripts
from mye_agents.llm.provider import Provider, complete
from mye_agents.llm.types import (
    ChatRequest,
    Done,
    Message,
    TextBlock,
    TextDelta,
    ToolCall,
    ToolCallReady,
)
from mye_agents.personas import load_all
from mye_kit.contracts import PERSONA_IDS, PatchAuthor, ReportPatch

SCRIPTS = {
    "a": [{"tool_calls": [{"name": "report_read", "input": {"section": "all"}}]}, {"text": "x" * 100}],
    "b": [{"text": "from b"}],
}


def req(persona: str, assistant_turns: int = 0) -> ChatRequest:
    msgs = [Message.user("go")]
    for _ in range(assistant_turns):
        msgs += [Message("assistant", [TextBlock("t")]), Message.user("more")]
    return ChatRequest(system="s", messages=msgs, tags={"persona": persona})


async def events(p, r):
    return [e async for e in p.stream(r, "fake-model")]


def test_is_provider():
    assert isinstance(FakeProvider(), Provider)


async def test_step_selection_stateless_and_clamped():
    p = FakeProvider(SCRIPTS)
    r0 = await complete(p, req("a", 0), "m")
    assert r0.stop_reason == "tool_use"
    assert r0.tool_calls[0].name == "report_read"
    assert (await complete(p, req("a", 0), "m")).tool_calls  # same input, same step
    assert (await complete(p, req("a", 1), "m")).stop_reason == "end_turn"
    assert (await complete(p, req("a", 7), "m")).text == "x" * 100  # clamped


async def test_persona_routing_and_default():
    p = FakeProvider(SCRIPTS, default=[{"text": "dflt"}])
    assert (await complete(p, req("b"), "m")).text == "from b"
    assert (await complete(p, req("zzz"), "m")).text == "dflt"
    assert len(p.requests) == 2


async def test_chunking_ids_usage():
    p = FakeProvider(SCRIPTS, chunk_chars=40)
    evs = await events(p, req("a", 1))
    deltas = [e for e in evs if isinstance(e, TextDelta)]
    assert [len(d.text) for d in deltas] == [40, 40, 20]
    assert isinstance(evs[-1], Done)
    assert evs[-1].response.usage.input_tokens == 100
    assert evs[-1].response.usage.output_tokens == 50
    evs = await events(p, req("a", 0))
    ready = [e for e in evs if isinstance(e, ToolCallReady)]
    assert ready[0].call.id == "fake_a_0_0"
    assert isinstance(evs[-1].response.content[0], ToolCall)
    assert await p.list_models() == ["fake-model"]


def test_offline_scripts_cover_all_personas_and_validate():
    scripts = offline_scripts()
    assert set(scripts) == set(PERSONA_IDS)
    for pid, steps in scripts.items():
        spec = load_all()[pid].spec
        assert steps[-1]["text"].endswith("offline fake run.")
        for step in steps:
            for call in step.get("tool_calls", []):
                assert call["name"] in spec.tools
                if call["name"] == "propose_patch":
                    ops = _resolve(call["input"]["ops"], [1, 2, 3])
                    patch = ReportPatch(idea_id="idea-one", base_version=1, reason=call["input"]["reason"],
                                        author=PatchAuthor(kind="persona", id=pid), ops=ops)
                    if pid == "intake":
                        assert [o.op for o in patch.ops] == ["setThesis"] + ["setAssumption"] * 3
                    else:
                        by_dim = {f.finding.id: f.finding for f in patch.ops if f.op == "addFinding"}
                        scores = [o for o in patch.ops if o.op == "setScore"]
                        assert [o.dimension for o in scores] == list(spec.owns)
                        assert len(by_dim) >= max(1, len(spec.owns))
                        for op in scores:
                            assert float(op.score).is_integer() and len(op.rationale) >= 20
                            assert op.evidence_ids and op.would_change
                            for fid in op.evidence_ids:  # evidence is a finding on the scored dimension
                                assert by_dim[fid].dimension == op.dimension
                                assert by_dim[fid].grounding.kind in ("cited", "graph")
                    if pid == "ic":
                        assert any(c["name"] == "engine_score" and c["input"] == {"op": "assess"}
                                   for st in steps for c in st.get("tool_calls", []))


def test_fake_engine_coverage_is_shape_valid():
    from mye_agents.fakes import fake_engine

    run = fake_engine()
    graph = {"version": 3, "nodes": [], "edges": []}
    out = run("graph.coverage", {"graph": graph, "financeDerived": {"runwayMonths": 6}})
    assert set(out) == {"rows", "founderFit", "agentContext"}
    assert out["rows"] == [] and 0 <= out["founderFit"] <= 10
    assert out["agentContext"]["graphVersion"] == 3
    assert out["agentContext"]["financeDerived"] == {"runwayMonths": 6}
    assert run("other.op", {}) == {"op": "other.op", "ok": True}
    assert fake_engine({"graph.coverage": {"x": 1}})("graph.coverage", {}) == {"x": 1}
