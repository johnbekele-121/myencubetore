from __future__ import annotations

import pytest
from mye_agents.fakes import FakeFetcher, FakeGraph, FakeReports, FakeSearch, fake_engine
from mye_agents.llm.types import ToolSpec
from mye_agents.personas import get
from mye_agents.tools.registry import ToolContext, ToolError, run_tool, tool_specs
from mye_kit.engine import EngineClient, LocalTransport
from mye_kit.events import LocalBus

PAGE = {"title": "Page", "text": "The quick brown fox jumps over the lazy dog."}
ALL = ["web_search", "fetch_source", "cite", "propose_patch", "ask_founder", "report_read"]


@pytest.fixture
def bus(tmp_path):
    return LocalBus(tmp_path)


@pytest.fixture
def ctx(bus):
    return ToolContext(
        run_id="r_1", idea_id="idea-one", user_id="u_example", persona_id="market", base_version=1,
        owns=("market",), publisher=bus, engine=EngineClient(LocalTransport(fake_engine())),
        search=FakeSearch({"fox": [{"title": "t", "url": "https://x.test/a", "snippet": "s"}]}),
        fetcher=FakeFetcher({"https://x.test/a": PAGE}),
        reports=FakeReports({"sources": []}), graph=FakeGraph())


async def test_not_allowed(ctx):
    with pytest.raises(ToolError, match="not allowed"):
        await run_tool("cite", ctx, {}, ["report_read"])


async def test_invalid_json_marker(ctx):
    with pytest.raises(ToolError, match="not valid JSON"):
        await run_tool("web_search", ctx, {"__invalid_json__": "{"}, ALL)


async def test_schema_violation(ctx):
    with pytest.raises(ToolError, match="query"):
        await run_tool("web_search", ctx, {}, ALL)
    with pytest.raises(ToolError, match="max_results"):
        await run_tool("web_search", ctx, {"query": "fox", "max_results": 99}, ALL)


async def test_search_and_fetch_async(ctx):
    res = await run_tool("web_search", ctx, {"query": "the fox"}, ALL)
    assert res["results"][0]["url"] == "https://x.test/a"
    page = await run_tool("fetch_source", ctx, {"url": "https://x.test/a"}, ALL)
    assert page["url"] == "https://x.test/a" and "Title: Page" in page["content"]
    assert page["content"].startswith("<untrusted-web-content source=")


async def test_cite_requires_fetch_and_verbatim_quote(ctx):
    args = {"url": "https://x.test/a", "title": "T", "publisher": "P", "kind": "docs",
            "quote": "quick brown fox"}
    with pytest.raises(ToolError, match="fetch_source"):
        await run_tool("cite", ctx, args, ALL)
    await run_tool("fetch_source", ctx, {"url": "https://x.test/a"}, ALL)
    with pytest.raises(ToolError, match="verbatim"):
        await run_tool("cite", ctx, {**args, "quote": "a slow green turtle"}, ALL)
    assert await run_tool("cite", ctx, args, ALL) == {"sourceId": 1}
    assert [s.id for s in ctx.sources] == [1]


async def test_propose_patch_emits_event_and_accepts_new_ops(ctx, bus):
    ctx.persona_id, ctx.owns = "intake", ()
    ops = [{"op": "setThesis", "thesis": "A generic synthetic thesis."},
           {"op": "setAssumption", "assumptionId": "A1", "status": "open", "text": "Synthetic assumption."}]
    res = await run_tool("propose_patch", ctx, {"reason": "test", "ops": ops}, ALL)
    assert res == {"accepted": True, "ops": 2}
    events = bus.of_type("report.patch.proposed")
    assert len(events) == 1
    assert len(ctx.patches) == 1


async def test_propose_patch_invalid_op(ctx):
    with pytest.raises(ToolError, match=r"invalid (patch|arguments)"):
        await run_tool("propose_patch", ctx, {"reason": "test", "ops": [{"op": "nope"}]}, ALL)


async def test_ask_founder_queue(ctx):
    args = {"question": "Who pays?", "why": "buyer unclear", "dimension": "gtm",
            "rubric": ["a", "b", "c", "d"]}
    assert await run_tool("ask_founder", ctx, args, ALL) == {"queued": 1}
    assert ctx.questions[0]["by"] == "market"


async def test_engine_tool_sync_engine(ctx):
    res = await run_tool("engine_finance", ctx, {"inputs": {}}, ["engine_finance"])
    assert res["ok"] is True


def test_tool_specs_neutral():
    specs = tool_specs(get("intake").spec)
    assert all(isinstance(s, ToolSpec) for s in specs)
    assert [s.name for s in specs] == get("intake").spec.tools


FINDING = {"id": "f1", "persona": "intake", "text": "A synthetic finding.", "dimension": "market",
           "grounding": {"kind": "estimate", "method": "synthetic"}}


async def propose(ctx, ops):
    return await run_tool("propose_patch", ctx, {"reason": "test", "ops": ops}, ALL)


async def test_cite_whitespace_normalised_and_partial_rejected(ctx):
    await run_tool("fetch_source", ctx, {"url": "https://x.test/a"}, ALL)
    base = {"url": "https://x.test/a", "title": "T", "publisher": "P", "kind": "docs"}
    ok = await run_tool("cite", ctx, {**base, "quote": "The  QUICK\nbrown   fox jumps"}, ALL)
    assert ok == {"sourceId": 1}
    # long quote whose first 60 chars match but whose tail does not
    bad = "The quick brown fox jumps over the lazy dog. And then something invented"
    with pytest.raises(ToolError, match="verbatim"):
        await run_tool("cite", ctx, {**base, "quote": bad}, ALL)
    with pytest.raises(ToolError, match="quote"):
        await run_tool("cite", ctx, {**base, "quote": "short"}, ALL)
    with pytest.raises(ToolError, match="quote"):
        await run_tool("cite", ctx, {**base, "quote": "x" * 1001}, ALL)


async def test_url_pattern_and_limits(ctx):
    with pytest.raises(ToolError, match="url"):
        await run_tool("fetch_source", ctx, {"url": "file:///etc/passwd"}, ALL)
    with pytest.raises(ToolError, match="url"):
        await run_tool("fetch_source", ctx, {"url": "https://x.test/" + "a" * 2048}, ALL)
    with pytest.raises(ToolError, match="query"):
        await run_tool("web_search", ctx, {"query": "q" * 301}, ALL)
    with pytest.raises(ToolError, match="reason"):
        await run_tool("propose_patch", ctx, {"reason": "r" * 301, "ops": [{"op": "setThesis"}]}, ALL)
    with pytest.raises(ToolError, match="rubric"):
        await run_tool("ask_founder", ctx, {"question": "q", "why": "w", "dimension": "d",
                                            "rubric": ["a", "b", "c", "x" * 201]}, ALL)
    with pytest.raises(ToolError, match="question"):
        await run_tool("ask_founder", ctx, {"question": "q" * 601, "why": "w", "dimension": "d",
                                            "rubric": ["a", "b", "c", "d"]}, ALL)


async def test_engine_runs_in_thread(ctx):
    import threading

    seen = []
    orig = ctx.engine.call

    def spy(op, payload):
        seen.append(threading.current_thread())
        return orig(op, payload)

    ctx.engine.call = spy
    await run_tool("engine_finance", ctx, {"inputs": {}}, ["engine_finance"])
    assert seen and seen[0] is not threading.main_thread()


async def test_add_finding_forces_persona_and_checks_dimension(ctx):
    await propose(ctx, [{"op": "addFinding", "finding": FINDING}])
    assert ctx.patches[0].ops[0].finding.persona == "market"
    with pytest.raises(ToolError, match="addFinding"):
        await propose(ctx, [{"op": "addFinding", "finding": {**FINDING, "dimension": "finance"}}])
    no_dim = {k: v for k, v in FINDING.items() if k != "dimension"}
    await propose(ctx, [{"op": "addFinding", "finding": no_dim}])


async def test_empty_owns_rejects_dimension_bound_ops(ctx):
    ctx.owns = ()
    with pytest.raises(ToolError, match="addFinding"):
        await propose(ctx, [{"op": "addFinding", "finding": FINDING}])
    with pytest.raises(ToolError, match="setScore"):
        await propose(ctx, [{"op": "setScore", "dimension": "market", "score": 5}])
    no_dim = {k: v for k, v in FINDING.items() if k != "dimension"}
    await propose(ctx, [{"op": "addFinding", "finding": no_dim}])


async def test_score_ops_need_owned_dimension(ctx):
    await propose(ctx, [{"op": "setScore", "dimension": "market", "score": 5},
                        {"op": "adjustScore", "dimension": "market", "delta": 1, "evidence": "synthetic"}])
    with pytest.raises(ToolError, match="setScore"):
        await propose(ctx, [{"op": "setScore", "dimension": "finance", "score": 5}])
    with pytest.raises(ToolError, match="adjustScore"):
        await propose(ctx, [{"op": "adjustScore", "dimension": "finance", "delta": 1,
                             "evidence": "synthetic"}])


async def test_remove_finding_only_own(ctx):
    ctx.reports = FakeReports({"sources": [], "findings": [{"id": "old-mine", "persona": "market"},
                                                           {"id": "old-other", "persona": "finance"}]})
    await propose(ctx, [{"op": "removeFinding", "findingId": "old-mine"}])
    with pytest.raises(ToolError, match="removeFinding"):
        await propose(ctx, [{"op": "removeFinding", "findingId": "old-other"}])
    with pytest.raises(ToolError, match="removeFinding"):
        await propose(ctx, [{"op": "removeFinding", "findingId": "missing"}])
    # a finding added earlier in the same patch counts as own
    await propose(ctx, [{"op": "addFinding", "finding": FINDING}, {"op": "removeFinding", "findingId": "f1"}])


async def test_thesis_and_assumption_text_intake_only(ctx):
    with pytest.raises(ToolError, match="setThesis"):
        await propose(ctx, [{"op": "setThesis", "thesis": "A synthetic thesis text."}])
    with pytest.raises(ToolError, match="setAssumption"):
        await propose(ctx, [{"op": "setAssumption", "assumptionId": "A1", "status": "open",
                             "text": "Synthetic."}])
    await propose(ctx, [{"op": "setAssumption", "assumptionId": "A1", "status": "pass"}])
    ctx.persona_id = "intake"
    ctx.owns = ()
    await propose(ctx, [{"op": "setThesis", "thesis": "A synthetic thesis text."},
                        {"op": "setAssumption", "assumptionId": "A1", "status": "open",
                         "text": "Synthetic."}])


async def test_set_scenario_rejected(ctx):
    scenario = {"market": "PL", "funding": "bootstrapped"}
    with pytest.raises(ToolError, match="setScenario"):
        await propose(ctx, [{"op": "setScenario", "scenario": scenario}])


async def test_too_many_ops_rejected(ctx):
    ops = [{"op": "setAssumption", "assumptionId": "A1", "status": "pass"}] * 51
    with pytest.raises(ToolError, match=r"too many ops \(max 50\)"):
        await propose(ctx, ops)
    await propose(ctx, ops[:50])


async def test_auto_sources_come_first(ctx):
    await run_tool("fetch_source", ctx, {"url": "https://x.test/a"}, ALL)
    await run_tool("cite", ctx, {"url": "https://x.test/a", "title": "T", "publisher": "P", "kind": "docs",
                                 "quote": "quick brown fox"}, ALL)
    cited = {**FINDING, "grounding": {"kind": "cited", "sourceIds": [1]}}
    res = await propose(ctx, [{"op": "addFinding", "finding": cited}])
    assert res["ops"] == 2
    assert [o.op for o in ctx.patches[0].ops] == ["addSource", "addFinding"]


async def test_patch_event_failure_is_swallowed(ctx):
    class Broken:
        def publish(self, *a, **k):
            raise ConnectionError("down")

    ctx.publisher = Broken()
    assert (await propose(ctx, [{"op": "setAssumption", "assumptionId": "A1", "status": "pass"}]))["accepted"]


async def test_model_authored_add_source_is_rejected(ctx):
    inj = {"op": "addSource", "source": {"id": 1, "title": "T", "publisher": "P", "kind": "docs",
                                         "url": "https://x.test/a", "quote": "invented quote"}}
    with pytest.raises(ToolError):
        await propose(ctx, [inj])
    assert not ctx.patches


async def test_add_source_rejected_by_tool_even_past_schema(ctx):
    from mye_agents.tools.builtin import propose_patch
    inj = {"op": "addSource", "source": {"id": 1, "title": "T", "publisher": "P", "kind": "docs",
                                         "url": "https://x.test/a", "quote": "invented quote"}}
    with pytest.raises(ToolError, match="cite"):
        await propose_patch(ctx, {"reason": "r", "ops": [inj]})
    assert not ctx.patches


async def test_cited_source_lands_and_forged_variant_rejected(ctx):
    from mye_agents.tools.builtin import _reject_model_sources
    await run_tool("fetch_source", ctx, {"url": "https://x.test/a"}, ALL)
    await run_tool("cite", ctx, {"url": "https://x.test/a", "title": "T", "publisher": "P", "kind": "docs",
                                 "quote": "quick brown fox"}, ALL)
    real = ctx.sources[0].dump()
    _reject_model_sources(ctx, [{"op": "addSource", "source": real}])  # identical to cite record: ok
    with pytest.raises(ToolError):
        _reject_model_sources(ctx, [{"op": "addSource", "source": {**real, "quote": "forged"}}])
    cited = {**FINDING, "grounding": {"kind": "cited", "sourceIds": [1]}}
    await propose(ctx, [{"op": "addFinding", "finding": cited}])
    assert [o.op for o in ctx.patches[0].ops] == ["addSource", "addFinding"]
