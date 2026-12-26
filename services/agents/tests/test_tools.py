from __future__ import annotations

import pytest
from mye_agents.fakes import FakeFetcher, FakeGraph, FakeReports, FakeSearch, fake_engine
from mye_agents.llm.types import ToolSpec
from mye_agents.personas import get
from mye_agents.tools.registry import ToolContext, ToolError, run_tool, tool_specs
from mye_kit.engine import EngineClient, EngineError, LocalTransport, default_engine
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
    assert res == {"accepted": True, "ops": 2, "findingIds": []}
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


UE = {"currency": "USD", "unitPrice": 20, "unitVariableCost": 5, "customers": 100, "cacPerCustomer": 30,
      "monthlyChurn": 0.05, "fixedCostsMonthly": 500, "label": "base"}


def recording_ctx(ctx, report=None, output=None):
    calls = []

    def run(op, inp):
        calls.append((op, inp))
        return output if output is not None else {"ok": True}

    ctx.engine = EngineClient(LocalTransport(run))
    if report is not None:
        ctx.reports = FakeReports(report)
    return calls


async def test_unit_economics_validates_then_calls_engine(ctx):
    out = {"currency": "USD", "ltv": 300.0}
    calls = recording_ctx(ctx, output=out)
    res = await run_tool("engine_unit_economics", ctx, UE, ["engine_unit_economics"])
    assert res == out
    assert calls == [("finance.unitEconomics", UE)]


async def test_unit_economics_rejects_bad_input(ctx):
    calls = recording_ctx(ctx)
    for bad in ({}, {**UE, "monthlyChurn": 0}, {**UE, "currency": "usd"}, {**UE, "extra": 1},
                {**UE, "unitPrice": -1}):
        with pytest.raises(ToolError, match="invalid arguments"):
            await run_tool("engine_unit_economics", ctx, bad, ["engine_unit_economics"])
    assert calls == []


def test_unit_economics_schema_is_the_contract_with_descriptions():
    from mye_agents.tools import builtin  # noqa: F401
    from mye_agents.tools.registry import REGISTRY
    from mye_kit.contracts import UnitEconomicsInput
    from mye_kit.schemas import load_schema

    t = REGISTRY["engine_unit_economics"]
    contract = load_schema("engine")["$defs"]["UnitEconomicsInput"]
    assert t.input_schema["properties"] == contract["properties"]
    assert set(t.input_schema["required"]) == set(contract["required"])
    assert all(p.get("description") for p in t.input_schema["properties"].values())
    # the pydantic model accepts exactly the schema's field names
    assert {f.alias for f in UnitEconomicsInput.model_fields.values()} == set(contract["properties"])
    assert t.description.startswith("Unit economics engine: contribution, LTV, CAC payback")
    assert "engine_finance" not in REGISTRY


async def test_engine_error_becomes_tool_error(ctx):
    def boom(op, inp):
        raise EngineError("bad_input: nope")

    ctx.engine = EngineClient(LocalTransport(boom))
    with pytest.raises(ToolError, match=r"finance\.unitEconomics failed: bad_input"):
        await run_tool("engine_unit_economics", ctx, UE, ["engine_unit_economics"])


DIMS = [{"key": "market", "label": "Market", "weight": 1.0, "score": 7.0, "owner": "market",
         "assessed": True}]


async def test_score_assess_sends_the_whole_report_and_no_numbers(ctx):
    report = {"dimensions": DIMS, "gate": 7.5, "sources": [], "scoringModel": 2}
    calls = recording_ctx(ctx, report=report)
    await run_tool("engine_score", ctx, {"op": "assess"}, ["engine_score"])
    assert calls == [("score.assess", {"report": report})]


async def test_score_overall_is_not_offered_to_personas(ctx):
    recording_ctx(ctx, report={"dimensions": DIMS, "sources": []})
    with pytest.raises(ToolError, match="op"):
        await run_tool("engine_score", ctx, {"op": "overall"}, ["engine_score"])


async def test_score_apply_patch_sends_report_and_patch(ctx):
    report = {"dimensions": DIMS, "sources": []}
    calls = recording_ctx(ctx, report=report)
    res = await run_tool("engine_score", ctx, {"op": "applyPatch", "patch": {"ops": []}}, ["engine_score"])
    assert calls == [("score.applyPatch", {"report": report, "patch": {"ops": []}})]
    assert res == {"ok": True}


async def test_score_apply_patch_preview_drops_the_report(ctx):
    recording_ctx(ctx, report={"dimensions": DIMS, "sources": []},
                  output={"report": {"big": 1}, "diff": {"d": 1}, "assessment": {"a": 1}})
    res = await run_tool("engine_score", ctx, {"op": "applyPatch", "patch": {"ops": []}}, ["engine_score"])
    assert res == {"diff": {"d": 1}, "assessment": {"a": 1}}


async def test_score_assess_live_engine(ctx):
    pytest.importorskip("mye_engine")
    ctx.engine = default_engine()
    ctx.reports = FakeReports({"ideaId": "idea-one", "version": 1,
                               "scenario": {"market": "NL", "funding": "vc"},
                               "thesis": "A cargo-bike rental thesis.", "dimensions": DIMS, "findings": [],
                               "assumptions": [], "sources": [], "gate": 6.5, "scoringModel": 2,
                               "createdAt": "2026-01-01T00:00:00Z"})
    res = await run_tool("engine_score", ctx, {"op": "assess"}, ["engine_score"])
    assert res["lens"] == "vc" and res["verdict"] == "needs-evidence" and res["total"] == 1


async def test_unit_economics_live_engine_when_op_exists(ctx):
    pytest.importorskip("mye_engine")
    ctx.engine = default_engine()
    try:
        res = await run_tool("engine_unit_economics", ctx, UE, ["engine_unit_economics"])
    except ToolError as e:
        if "unknown" in str(e) or "bad_input" in str(e) or "unsupported" in str(e):
            pytest.skip("finance.unitEconomics not in this engine build")
        raise
    assert res["currency"] == "USD"


def test_tool_specs_neutral():
    specs = tool_specs(get("intake").spec)
    assert all(isinstance(s, ToolSpec) for s in specs)
    assert [s.name for s in specs] == get("intake").spec.tools


FINDING = {"id": "f-market-one", "persona": "intake", "text": "A synthetic finding.", "dimension": "market",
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
    await run_tool("engine_unit_economics", ctx, UE, ["engine_unit_economics"])
    assert seen and seen[0] is not threading.main_thread()


async def test_add_finding_forces_persona_and_checks_dimension(ctx):
    await propose(ctx, [{"op": "addFinding", "finding": FINDING}])
    assert ctx.patches[0].ops[0].finding.persona == "market"
    with pytest.raises(ToolError, match="addFinding"):
        other = {**FINDING, "id": "f-market-two", "dimension": "finance"}
        await propose(ctx, [{"op": "addFinding", "finding": other}])
    no_dim = {k: v for k, v in FINDING.items() if k not in ("dimension", "id")}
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
    await propose(ctx, [{"op": "addFinding", "finding": FINDING},
                        {"op": "removeFinding", "findingId": "f-market-one"}])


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
