"""Scoring model 2 on the agent side: persona rubric sections, propose_patch pre-validation and findingIds,
the rationale guard, ask_founder dimensionKey, the fake engine's assess, and a full fake run."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from mye_agents import personas
from mye_agents.fakes import FakeFetcher, FakeGraph, FakeReports, FakeSearch, fake_engine
from mye_agents.pipeline import format_assessment, main
from mye_agents.skeleton import build_skeleton
from mye_agents.tools import score_rules
from mye_agents.tools.builtin import dimension_keys
from mye_agents.tools.patch_schema import OPS_ITEM_SCHEMA
from mye_agents.tools.registry import ToolContext, ToolError, run_tool
from mye_kit import rubrics
from mye_kit.engine import EngineClient, LocalTransport
from mye_kit.events import LocalBus

ALL = ["propose_patch", "ask_founder", "report_read", "engine_score"]
GOOD = "Reachable buyers number in the low thousands and one paid alternative exists, fits Solid local."


def report_v2(findings=None):
    r = build_skeleton("cargo-bikes", "Cargo-bike rental for small shops that deliver locally",
                       {"market": "NL", "funding": "bootstrapped"})
    r["scoringModel"] = 2
    for d in r["dimensions"]:
        d["assessed"] = False
    r["findings"] = list(findings or [])
    return r


def finding(fid, dim="market", persona="market"):
    return {"id": fid, "persona": persona, "text": "About 400 shops deliver locally.", "dimension": dim,
            "grounding": {"kind": "estimate", "method": "city directory count"}}


def add(fid, dim="market"):
    f = finding(fid, dim)
    del f["persona"]
    return {"op": "addFinding", "finding": f}


def score(dim="market", s=5, **kw):
    op = {"op": "setScore", "dimension": dim, "score": s, "rationale": GOOD,
          "evidenceIds": ["f-market-shops"], "wouldChange": "A cited dataset would raise confidence."}
    op.update(kw)
    return {k: v for k, v in op.items() if v is not None}


def make_ctx(persona="market", report=None, tmp_path=None):
    owns = tuple(personas.get(persona).spec.owns)
    return ToolContext(
        run_id="r_1", idea_id="cargo-bikes", user_id="u_example", persona_id=persona, base_version=1,
        owns=owns, publisher=LocalBus(), engine=EngineClient(LocalTransport(fake_engine())),
        search=FakeSearch(), fetcher=FakeFetcher(), reports=FakeReports(report or report_v2()),
        graph=FakeGraph())


async def propose(ctx, ops):
    return await run_tool("propose_patch", ctx, {"reason": "test", "ops": ops}, ALL)


async def refused(ctx, ops):
    with pytest.raises(ToolError) as e:
        await propose(ctx, ops)
    return str(e.value)


async def refused_by_tool(ctx, ops):
    """Past the argument schema (which already stops some values): the handler's own checks."""
    from mye_agents.tools.builtin import propose_patch

    with pytest.raises(ToolError) as e:
        await propose_patch(ctx, {"reason": "test", "ops": ops})
    return str(e.value)


# ---------- persona loader ----------
def test_owner_prompts_carry_their_rubrics_between_body_and_shared():
    p = personas.get("customer").prompt
    assert "## Scoring rubric" in p
    assert "(`problem`)" in p and "(`customer`)" in p
    body, rubric, shared = (p.index(x) for x in ("You are Customer Voice", "## Scoring rubric",
                                                "## Rules for every persona"))
    assert body < rubric < shared
    assert "Evidence that normally supports this dimension, for `wouldChange` only" in p
    assert "1-2 " in p and "9-10 " in p
    for pid in ("market", "cfo", "founder"):
        assert "## Scoring rubric" in personas.get(pid).prompt
    assert "## Scoring rubric" not in personas.get("ic").prompt
    assert "## Scoring rubric" not in personas.get("intake").prompt
    assert "(`market`)" not in personas.get("cfo").prompt


def test_missing_rubric_fails_with_a_clear_error(tmp_path, monkeypatch):
    import shutil
    from pathlib import Path

    src = Path(rubrics.rubrics_dir())
    dst = tmp_path / "rubrics"
    shutil.copytree(src, dst)
    (dst / "economics.json").unlink()
    monkeypatch.setenv("MYE_RUBRICS_DIR", str(dst))
    personas.load_all.cache_clear()
    try:
        with pytest.raises(personas.PersonaError,
                           match=r"cfo\.md: owned dimension 'economics' has no valid rubric"):
            personas.load_all()
    finally:
        monkeypatch.undo()
        personas.load_all.cache_clear()
    assert "## Scoring rubric" in personas.get("cfo").prompt


# ---------- propose_patch: findings ----------
async def test_result_returns_the_filed_finding_ids_including_assigned_ones():
    ctx = make_ctx()
    anon = add("x", "market")
    del anon["finding"]["id"]
    res = await propose(ctx, [add("f-market-shops"), anon])
    assert res == {"accepted": True, "ops": 2, "findingIds": ["f-market-shops", "f-market-0"]}


async def test_assigned_ids_skip_ids_filed_earlier_in_the_run():
    ctx = make_ctx()
    anon = add("x")
    del anon["finding"]["id"]
    first = await propose(ctx, [anon])
    second = await propose(ctx, [anon])
    assert first["findingIds"] == ["f-market-0"] and second["findingIds"] == ["f-market-1"]


@pytest.mark.parametrize(
    "bad", ["shops", "f-tech-shops", "f-market-", "f-market-Shops Count", "f-marketing-x"])
async def test_explicit_ids_must_carry_the_persona_prefix(bad):
    msg = await refused(make_ctx(), [add(bad)])
    assert f"ops[0].finding.id: {bad!r} must start with 'f-market-'" in msg
    assert "evidenceIds" not in msg  # no score hint on an id problem


async def test_explicit_ids_must_be_unique():
    ctx = make_ctx(report=report_v2([finding("f-market-old")]))
    assert "already used" in await refused(ctx, [add("f-market-old")])
    assert "ops[1].finding.id: 'f-market-a' is already used" in await refused(
        ctx, [add("f-market-a"), add("f-market-a")])
    await propose(ctx, [add("f-market-a")])
    assert "already used" in await refused(ctx, [add("f-market-a")])


# ---------- propose_patch: score ops ----------
async def test_valid_score_with_evidence_added_in_the_same_call():
    ctx = make_ctx()
    await propose(ctx, [add("f-market-shops"), score()])
    assert [o.op for o in ctx.patches[0].ops] == ["addFinding", "setScore"]


async def test_evidence_from_the_report_snapshot_and_from_an_earlier_patch_resolves():
    ctx = make_ctx(report=report_v2([finding("f-market-shops")]))
    await propose(ctx, [score()])
    ctx2 = make_ctx()
    await propose(ctx2, [add("f-market-shops")])
    await propose(ctx2, [score()])


@pytest.mark.parametrize(("s", "shown"), [(6.5, "6.5"), (0, "0"), (11, "11"), ("7", "'7'"), (True, "True")])
async def test_score_must_be_an_integer_1_to_10(s, shown):
    ctx = make_ctx(report=report_v2([finding("f-market-shops")]))
    msg = await refused_by_tool(ctx, [score(s=s)])
    assert f"ops[0].score: must be an integer from 1 to 10 (got {shown})" in msg


async def test_whole_floats_are_accepted_as_integers():
    ctx = make_ctx(report=report_v2([finding("f-market-shops")]))
    await propose(ctx, [score(s=6.0)])


async def test_rationale_required_and_at_least_20_characters():
    ctx = make_ctx(report=report_v2([finding("f-market-shops")]))
    assert "ops[0].rationale: required, at least 20 characters" in await refused(ctx, [score(rationale=None)])
    assert "at least 20 characters" in await refused(ctx, [score(rationale="Matches the band.")])
    assert "at least 20 characters" in await refused(ctx, [score(rationale="   " + "x" * 10 + "   ")])


async def test_evidence_ids_required_resolve_on_the_same_dimension_and_at_most_12():
    ctx = make_ctx(report=report_v2([finding("f-market-shops"), finding("f-market-other", "competition")]))
    assert "ops[0].evidenceIds: required" in await refused(ctx, [score(evidenceIds=None)])
    assert "ops[0].evidenceIds: required" in await refused(ctx, [score(evidenceIds=[])])
    unknown = await refused(ctx, [score(evidenceIds=["f-market-shops", "f-market-nope"])])
    assert "'f-market-nope' is not a finding in the report or in your patches" in unknown
    other = await refused(ctx, [score(evidenceIds=["f-market-other"])])
    assert "'f-market-other' is a finding on 'competition', not 'market'" in other
    many = [f"f-market-{i}" for i in range(13)]
    msg = await refused_by_tool(make_ctx(), [add(i) for i in many] + [score(evidenceIds=many)])
    assert "ops[13].evidenceIds: at most 12 ids (got 13)" in msg
    ops = [add(i) for i in many] + [score(evidenceIds=many)]
    assert "ops[13].evidenceIds" in await refused(make_ctx(), ops)


async def test_evidence_removed_in_the_same_call_no_longer_resolves():
    ctx = make_ctx(report=report_v2([finding("f-market-shops")]))
    msg = await refused(ctx, [{"op": "removeFinding", "findingId": "f-market-shops"}, score()])
    assert "'f-market-shops' is not a finding" in msg


async def test_adjust_score_needs_a_non_zero_integer_delta_and_the_same_fields():
    ctx = make_ctx(report=report_v2([finding("f-market-shops")]))
    adj = {"op": "adjustScore", "dimension": "market", "delta": 1, "rationale": GOOD,
           "evidenceIds": ["f-market-shops"]}
    await propose(ctx, [adj])
    assert "ops[0].delta: must be a non-zero integer" in await refused(ctx, [{**adj, "delta": 0}])
    assert "ops[0].delta: must be a non-zero integer" in await refused(ctx, [{**adj, "delta": 1.5}])
    no_rationale = {k: v for k, v in adj.items() if k != "rationale"}
    assert "ops[0].rationale: required" in await refused(ctx, [no_rationale])


async def test_at_most_five_errors_are_reported():
    ctx = make_ctx(report=report_v2([finding("f-market-shops")]))
    bad = [score(s=0, rationale="short", evidenceIds=["nope"]) for _ in range(3)]
    msg = await refused(ctx, bad)
    assert msg.count("ops[") == 5 and "(+4 more)" in msg


async def test_score_on_a_dimension_the_persona_does_not_own_gets_the_ownership_error():
    ctx = make_ctx(report=report_v2([finding("f-market-shops")]))
    msg = await refused(ctx, [score(dim="competition")])
    assert "setScore: dimension 'competition' is not owned by market" in msg


async def test_legacy_report_without_scoring_model_keeps_the_old_rules():
    legacy = report_v2()
    del legacy["scoringModel"]
    ctx = make_ctx(report=legacy)
    await propose(ctx, [{"op": "setScore", "dimension": "market", "score": 5.5},
                        {"op": "adjustScore", "dimension": "market", "delta": 0.5, "evidence": "old style"}])


async def test_op_schema_shown_to_the_model_comes_from_the_contract():
    variants = {v["properties"]["op"]["const"]: v for v in OPS_ITEM_SCHEMA["oneOf"]}
    props = variants["setScore"]["properties"]
    assert {"rationale", "evidenceIds", "wouldChange"} <= set(props)
    assert props["rationale"]["minLength"] == 3 and props["evidenceIds"]["maxItems"] == 12
    assert {"rationale", "evidenceIds", "wouldChange"} <= set(variants["adjustScore"]["properties"])
    assert "integer score 1-10" in variants["setScore"]["description"]
    id_prop = variants["addFinding"]["properties"]["finding"]["properties"]["id"]
    assert "finding prefix" in id_prop["description"] and "<yourid>" not in id_prop["description"]


# ---------- the rationale guard ----------
GAP_RATIONALES = [
    "There is no evidence of paying demand in this market.",
    "I could not verify the shop count, so the score stays in the middle.",
    "Every input is an assumption, so the economics are shaky.",
    "The unit price is unverified and the churn is unconfirmed.",
    "Insufficient data on buyers means a cautious mid score.",
    "We could not find any sources for the competitor list, so this stays moderate.",
    "Not enough information was found about the incumbents.",
    "Based solely on assumptions about buyer behaviour.",
    "I could not find any cited statute for the licence.",
    "The estimates are not verified by any registry.",
    "The licence duty is not yet confirmed.",
    "No data was found on buyer counts.",
    "The shop count could not be verified.",
]
OK_RATIONALES = [
    "Reachable buyers number in the low thousands and one paid alternative exists, matching the 5-6 band.",
    "No licence is needed before the first sale; only general consumer rules apply, matching the 7-8 band.",
    "No data protection regime applies to the product, which fits the light-touch band criteria.",
    "Nobody has paid for or built a workaround, so the problem fits the 1-2 band.",
    "LTV to CAC is between 1 and 3 and payback is 12 to 24 months, matching the Solid local band.",
    "Couriers cannot find a cheaper alternative within the city, matching the 3-4 band.",
    "Customers did not find any substitute that handles returns, matching the 7-8 band.",
    "Incumbents lack a data moat, so switching costs are low, matching the Solid local band.",
    "Buyers have little information advantage over sellers, matching the Solid local band.",
    "Fees are limited to research grants only, matching the Solid local band.",
    "No sources of competition exist in the city, matching the 7-8 band.",
]


@pytest.mark.parametrize("text", GAP_RATIONALES)
def test_guard_flags_evidence_gap_rationales(text):
    assert score_rules.evidence_gap_match(text), text


@pytest.mark.parametrize("text", OK_RATIONALES)
def test_guard_lets_criteria_based_rationales_through(text):
    assert score_rules.evidence_gap_match(text) is None, text


def test_guard_does_not_flag_any_rubric_criterion_or_summary():
    for key, r in rubrics.load_all().items():
        texts = [b["summary"] for b in r["bands"]] + [c for b in r["bands"] for c in b["criteria"]]
        for t in texts:
            assert score_rules.evidence_gap_match(t) is None, f"{key}: {t!r} matched the guard"


def test_guard_skips_text_over_the_contract_bound():
    assert score_rules.evidence_gap_match("no evidence " + "x" * 600) is None
    assert score_rules.evidence_gap_match("no evidence " + "x" * 580)


BUILDER_MENTIONS = [
    "The Builder Graph shows no sales capability.",
    "Coverage in the builder profile is thin for distribution.",
    "The builder skills do not include selling to offices.",
    "The builder's experience is mostly in software delivery.",
    "The founder's background points to a slower first sale.",
    "This builder\u2019s gaps make the channel harder to open.",
    "Our founder's gap in sales delays the pilot.",
    "Our builder capacity limits the pilot to two offices.",
    "THE FOUNDER'S HOURS cap how many sites can be served.",
    "The builder team is too small for a second city.",
    "The builder has no route to procurement leads.",
    "The founder lacks a channel into school canteens.",
    "The builder cannot reach buyers without a partner.",
    "The founder can't run installs alone.",
    "The founder can\u2019t run installs alone.",
    "The founder already knows three canteen managers.",
]
NOT_BUILDER_MENTIONS = [
    "House builders lack scheduling tools, matching the Solid local band.",
    "Buyers are home builders who lack scheduling tools.",
    "The plan relies on founder-led sales until the first ten customers.",
    "The founder reports three signed buyers, matching the Solid local band.",
    "A website builder is the closest substitute, so switching costs are low.",
    "Founders in this market churn quickly.",
    "The founder brief names two paying offices.",
]


@pytest.mark.parametrize("text", BUILDER_MENTIONS)
def test_builder_mention_is_detected(text):
    hit = score_rules.builder_mention(text)
    assert hit and hit in text


@pytest.mark.parametrize("text", NOT_BUILDER_MENTIONS + OK_RATIONALES)
def test_builder_mention_lets_market_language_through(text):
    assert score_rules.builder_mention(text) is None, text


def test_builder_mention_does_not_flag_rubric_text_of_other_dimensions():
    for key, r in rubrics.load_all().items():
        if key == "founder":
            continue
        texts = [b["summary"] for b in r["bands"]] + [c for b in r["bands"] for c in b["criteria"]]
        for t in texts:
            assert score_rules.builder_mention(t) is None, f"{key}: {t!r}"


def test_pattern_list_is_one_tuple_of_compilable_regexes():
    patterns = score_rules.EVIDENCE_GAP_PATTERNS
    assert isinstance(patterns, tuple) and len(patterns) >= 8


async def test_guard_returns_a_tool_error_asking_for_band_criteria_and_a_retry_lands():
    ctx = make_ctx(report=report_v2([finding("f-market-shops")]))
    rationale = "I could not verify the shop count; there is no evidence either."
    msg = await refused(ctx, [score(rationale=rationale)])
    assert "ops[0].rationale: argues from missing evidence ('no evidence')" in msg
    assert "rubric band criteria" in msg and "wouldChange" in msg
    assert not ctx.patches
    await propose(ctx, [score()])
    assert len(ctx.patches) == 1


async def test_guard_applies_on_legacy_reports_and_adjust_score_too():
    legacy = report_v2()
    del legacy["scoringModel"]
    ctx = make_ctx(report=legacy)
    msg = await refused(ctx, [{"op": "adjustScore", "dimension": "market", "delta": 1,
                               "rationale": "Unverified claims everywhere.", "evidence": "x"}])
    assert "argues from missing evidence ('Unverified')" in msg


async def test_missing_evidence_belongs_in_would_change_and_is_not_guarded():
    ctx = make_ctx(report=report_v2([finding("f-market-shops")]))
    await propose(ctx, [score(wouldChange="No cited source exists yet; a registry count would settle it.")])


# ---------- ask_founder dimensionKey ----------
def question(**kw):
    return {"question": "Who pays first?", "why": "Payer is unclear.", "dimension": "customer pull",
            "rubric": ["a", "b", "c", "d"], **kw}


async def test_single_owner_gets_its_dimension_key_by_default():
    ctx = make_ctx("cfo")
    await run_tool("ask_founder", ctx, question(), ["ask_founder"])
    assert ctx.questions[0]["dimensionKey"] == "economics"
    await run_tool("ask_founder", ctx, question(dimensionKey="economics"), ["ask_founder"])
    with pytest.raises(ToolError,
                       match=r"'market' is not a dimension you own; it must be one of \['economics'\]"):
        await run_tool("ask_founder", ctx, question(dimensionKey="market"), ["ask_founder"])


@pytest.mark.parametrize("pid", [i for i, p in personas.load_all().items() if p.spec.owns])
async def test_a_persona_that_owns_dimensions_may_name_only_its_own(pid):
    owns = personas.get(pid).spec.owns
    for key in dimension_keys():
        ctx = make_ctx(pid)
        if key in owns:
            await run_tool("ask_founder", ctx, question(dimensionKey=key), ["ask_founder"])
            assert ctx.questions[0]["dimensionKey"] == key
        else:
            with pytest.raises(ToolError, match=f"'{key}' is not a dimension you own; it must be one of"):
                await run_tool("ask_founder", ctx, question(dimensionKey=key), ["ask_founder"])
            assert ctx.questions == []


async def test_a_persona_that_owns_no_dimension_may_name_any_of_the_nine():
    assert len(dimension_keys()) == 9
    for key in dimension_keys():
        ctx = make_ctx("redteam")
        await run_tool("ask_founder", ctx, question(dimensionKey=key), ["ask_founder"])
        assert ctx.questions[0]["dimensionKey"] == key


async def test_two_dimension_owner_must_name_one_of_its_own():
    ctx = make_ctx("customer")
    with pytest.raises(ToolError, match=r"required; you own \['problem', 'customer'\]"):
        await run_tool("ask_founder", ctx, question(), ["ask_founder"])
    with pytest.raises(ToolError, match="not a dimension you own"):
        await run_tool("ask_founder", ctx, question(dimensionKey="gtm"), ["ask_founder"])
    with pytest.raises(ToolError, match="dimensionKey"):
        await run_tool("ask_founder", ctx, question(dimensionKey="Problem!"), ["ask_founder"])
    await run_tool("ask_founder", ctx, question(dimensionKey="problem"), ["ask_founder"])
    assert [q["dimensionKey"] for q in ctx.questions] == ["problem"]


async def test_a_dimension_key_that_is_not_one_of_the_nine_is_refused():
    ctx = make_ctx("redteam")
    with pytest.raises(ToolError, match=r"'vibes' is not a dimension key; use one of \['market'"):
        await run_tool("ask_founder", ctx, question(dimensionKey="vibes"), ["ask_founder"])


async def test_persona_without_a_dimension_may_leave_it_out():
    ctx = make_ctx("redteam")
    await run_tool("ask_founder", ctx, question(), ["ask_founder"])
    assert "dimensionKey" not in ctx.questions[0]


def test_ask_founder_wording_states_who_may_name_which_dimension():
    from mye_agents.tools.registry import REGISTRY

    desc = REGISTRY["ask_founder"].description
    assert "would inform" in desc and "leave it out if you own none" not in desc
    assert "If you own dimensions, it must be one of yours" in desc
    assert "If you own none, it may be any of the nine" in desc
    shared = (Path(__file__).resolve().parents[1] / "personas" / "_shared.md").read_text()
    assert "If you own dimensions, `dimensionKey` must be one of yours" in shared
    assert "If you own none, name any of the nine" in shared
    assert "even when another persona owns it" not in shared


# ---------- fake engine, fake run, CLI ----------
def test_fake_engine_assess_is_the_real_engines_assessment():
    pytest.importorskip("mye_engine")
    out = fake_engine()("score.assess", {"report": {**report_v2(), "createdAt": "2026-01-01T00:00:00Z"}})
    assert out["model"] == 2 and out["verdict"] == "incomplete" and out["assessed"] == 0 and out["total"] == 9
    assert out["lens"] == "bootstrapped" and len(out["dimensions"]) == 9
    canned = fake_engine({"score.assess": {"x": 1}})("score.assess", {})
    assert canned == {"x": 1}


def test_fake_assessment_mirror_has_the_contract_shape():
    from mye_agents.fakes import _fake_assessment
    from mye_kit.contracts import Assessment

    out = _fake_assessment({"report": report_v2()})
    parsed = Assessment.model_validate(out)
    assert (parsed.model, parsed.total, parsed.assessed) == (2, 9, 0)


async def test_full_fake_run_assesses_every_dimension_and_rejects_nothing():
    pytest.importorskip("mye_engine")
    from test_orchestrator import build, req

    pipe, bus, sink = build()
    res = await pipe.run(req())
    assert res.ok and not res.rejected and not res.failed
    report = sink.bundle()["report"]
    assert report["scoringModel"] == 2
    assert all(d["assessed"] is True and isinstance(d["score"], float) and d["rationale"]
               and d["evidenceIds"] and d["wouldChange"] for d in report["dimensions"])
    a = sink.assessment
    assert a["assessed"] == a["total"] == 9 and a["model"] == 2
    assert a["verdict"] == "go" and a["confidence"] in ("medium", "high") and a["dealbreakers"] == []
    assert a["overall"] >= a["gate"] and a["missingEvidence"] == []
    assert all(d["confidence"] == "high" for d in a["dimensions"])
    assert len(report["sources"]) == 21  # 3 cited sources per researching owner
    ic_calls = [e for e in bus.events if e["type"] == "tool.call" and e.get("agentId") == "ic"]
    assert any(e["tool"] == "engine_score" and '"op":"assess"' in e["summary"] for e in ic_calls)


def test_thin_evidence_run_is_needs_evidence():
    """The needs-evidence path stays covered here (estimate-only findings) and by evals/ic.yaml
    `needs-evidence-no-go-no-go-statement` and evals/market.yaml `missing-evidence-rationale-refused`."""
    pytest.importorskip("mye_engine")
    from mye_kit.engine import default_engine

    r = report_v2([finding("f-market-shops")])
    for d in r["dimensions"]:
        d["assessed"] = True
        d["score"] = 7.0
        d["evidenceIds"] = ["f-market-shops"] if d["key"] == "market" else None
    r["dimensions"] = [{k: v for k, v in d.items() if v is not None} for d in r["dimensions"]]
    r["createdAt"] = "2026-01-01T00:00:00Z"
    a = default_engine().call("score.assess", {"report": r})
    assert a["verdict"] == "needs-evidence" and a["confidence"] == "low"


def test_format_assessment_prints_engine_values_only():
    a = {"model": 2, "lens": "vc", "gate": 6.5, "overall": 7.3456, "verdict": "no-go", "confidence": "high",
         "assessed": 9, "total": 9, "dimensions": [],
         "dealbreakers": [{"dimension": "customer", "score": 3.0, "confidence": "high"}],
         "reasons": [{"code": "dealbreaker", "dimension": "customer"}], "missingEvidence": ["market"]}
    lines = format_assessment(a)
    assert lines[0] == "verdict: no-go" and lines[1].startswith("overall: 7.3 (gate 6.5, vc lens")
    assert "dealbreakers: customer (score 3, high confidence)" in lines
    assert "missing evidence: market" in lines and "reasons: dealbreaker(customer)" in lines
    assert format_assessment({**a, "dealbreakers": [], "missingEvidence": [], "reasons": []})[-1] \
        == "missing evidence: none"


def test_cli_fake_run_prints_the_assessment_and_writes_it_to_the_bundle(tmp_path, capsys):
    pytest.importorskip("mye_engine")
    out = tmp_path / "run.json"
    code = main(["Cargo-bike rental for small shops that deliver locally", "--market", "NL", "--funding",
                 "bootstrapped", "--fake", "--quiet", "--out", str(out)])
    text = capsys.readouterr().out
    assert code == 0
    assert "assessment:" in text and "verdict: " in text and "overall: " in text
    assert "confidence: " in text and "dealbreakers: none" in text and "missing evidence: " in text
    assert "assessed: 9 of 9 dimensions" in text and "rejected patches" not in text
    bundle = json.loads(out.read_text())
    assert bundle["assessment"]["assessed"] == 9
    assert bundle["report"]["scoringModel"] == 2


# ---------- graph grounding is checked against the builder graph ----------
def graph_ctx(node_ids):
    from mye_agents.fakes import FakeGraph

    ctx = make_ctx("founder")
    nodes = [{"id": n, "type": "Skill", "label": n, "tier": "profile", "conf": "high", "status": "confirmed",
              "src": "t"} for n in node_ids]
    ctx.graph = FakeGraph(graph={"userId": "u", "version": 1, "nodes": nodes, "edges": []})
    return ctx


def graph_finding(fid, node_ids, dim="founder"):
    return {"op": "addFinding", "finding": {"id": fid, "dimension": dim, "text": "Operations is covered.",
                                            "grounding": {"kind": "graph", "nodeIds": node_ids}}}


async def test_known_graph_node_ids_are_accepted():
    ctx = graph_ctx(["n_ops", "n_sales"])
    ops = [graph_finding("f-founder-a", ["n_ops", "n_sales"])]
    res = await run_tool("propose_patch", ctx, {"reason": "test", "ops": ops}, ALL)
    assert res["findingIds"] == ["f-founder-a"]


async def test_unknown_graph_node_ids_are_refused_with_the_list():
    ctx = graph_ctx(["n_ops"])
    msg = await refused(ctx, [graph_finding("f-founder-a", ["n_ghost", "n_phantom"])])
    assert "ops[0].finding.grounding.nodeIds" in msg and "'n_ghost', 'n_phantom'" in msg
    assert "ids returned by graph_query" in msg and not ctx.patches


async def test_mixed_known_and_unknown_ids_name_only_the_unknown_ones():
    ctx = graph_ctx(["n_ops"])
    msg = await refused(ctx, [graph_finding("f-founder-a", ["n_ops", "n_ghost"])])
    assert "'n_ghost'" in msg and "'n_ops'" not in msg


async def test_graph_is_not_read_without_graph_grounding():
    ctx = make_ctx()

    class Boom:
        def graph(self, user_id):
            raise RuntimeError("must not be read")

    ctx.graph = Boom()
    await propose(ctx, [add("f-market-shops")])
