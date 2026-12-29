"""Round-4 hygiene: persona-specific id prefix, JSON-string ops, no field names or long floats in prose,
the question cap, and the precise ToolErrors for the friction seen in real-model runs."""

from __future__ import annotations

import json

import pytest
from mye_agents import personas
from mye_agents.tools import text_rules
from mye_agents.tools.registry import ToolError, run_tool
from test_score_tools import ALL, add, make_ctx, propose, question, refused, report_v2, score


# ---------- finding-id prefix ----------
@pytest.mark.parametrize("pid", sorted(personas.load_all()))
def test_every_persona_prompt_names_its_literal_id_prefix(pid):
    prompt = personas.get(pid).prompt
    assert f"Your finding ids start with `f-{pid}-`, for example `f-{pid}-key-point`" in prompt
    assert "<yourid>" not in prompt and "<persona" not in prompt


def test_shared_part_is_byte_identical_across_personas():
    shared = (personas.personas_dir() / "_shared.md").read_text().strip()
    for pid in personas.load_all():
        assert personas.get(pid).prompt.endswith(shared)


@pytest.mark.parametrize("persona,bad,fixed", [
    ("tech", "f-feas-hosting-cost", "f-tech-hosting-cost"),
    ("intel", "f-comp-direct-rival", "f-intel-direct-rival"),
    ("compliance", "f-regulatory-licence", "f-compliance-licence"),
    ("cfo", "f-econ-payback", "f-cfo-payback"),
    ("bizdev", "f-gtm-channel", "f-bizdev-channel"),
    ("market", "Shops Count", "f-market-shops-count"),
])
async def test_wrong_prefix_error_states_the_prefix_and_echoes_the_corrected_id(persona, bad, fixed):
    ctx = make_ctx(persona)
    f = add(bad, ctx.owns[0] if ctx.owns else "market")
    del f["finding"]["dimension"]
    msg = await refused(ctx, [f])
    assert f"must start with 'f-{persona}-'" in msg and f"use {fixed!r}" in msg


# ---------- ops as a JSON string ----------
async def test_ops_sent_as_a_json_string_are_decoded():
    ctx = make_ctx()
    ops = json.dumps([add("f-market-shops")])
    res = await run_tool("propose_patch", ctx, {"reason": "test", "ops": ops}, ALL)
    assert res["findingIds"] == ["f-market-shops"]


async def test_a_json_string_of_ops_still_gets_the_normal_validation():
    ctx = make_ctx()
    ops = json.dumps([add("f-tech-shops")])
    with pytest.raises(ToolError, match="must start with 'f-market-'"):
        await run_tool("propose_patch", ctx, {"reason": "test", "ops": ops}, ALL)


@pytest.mark.parametrize("ops", ["not json at all", '{"op": "setThesis"}', "[]", '"x"'])
async def test_ops_string_that_is_not_a_json_array_of_ops_keeps_the_schema_error(ops):
    with pytest.raises(ToolError, match="invalid arguments"):
        await run_tool("propose_patch", make_ctx(), {"reason": "test", "ops": ops}, ALL)


# ---------- text guard ----------
def test_field_names_come_from_the_engine_contract():
    names = text_rules.engine_field_names()
    assert {"ltvToCac", "contributionPerUnit", "cacPaybackMonths", "breakEvenCustomers",
            "monthlyProfitAtVolume", "missingEvidence"} <= names
    assert not {"iPhone", "PharmGo", "RxRoute", "YouTube", "score", "status"} & names


@pytest.mark.parametrize("text", [
    "iPhone users and PharmGo customers also use YouTube and RxRoute.",
    "The base plan costs 9.99 euros a month and churn is 12.5% a year.",
    "Between 2019-2024 the market grew; the law is Proclamation 1148/2019.",
    "LTV to CAC ratio of 2.7 and a payback of 5.2 months.",
    "Version 1.2.3.4 ships soon, see 192.168.100.1.",
])
def test_plain_text_passes(text):
    assert text_rules.text_problems(text) == []


@pytest.mark.parametrize("text,token", [
    ("The economics rationale: ltvToCac is 2.7.", "ltvToCac"),
    ("contributionPerUnit is 4.1 and cacPaybackMonths is 5.", "contributionPerUnit"),
    ("breakEvenCustomers sits at 38.", "breakEvenCustomers"),
    ("Profit: monthlyProfitAtVolume of 900.", "monthlyProfitAtVolume"),
    ("overall 6.333333333333333 sits below the 6.5 gate", "6.333333333333333"),
    ("Margin was 0.12345 of price.", "0.12345"),
])
def test_leaked_machine_output_is_found(text, token):
    problems = text_rules.text_problems(text)
    assert problems and any(token in p for p in problems)


def test_field_name_error_says_how_to_write_it():
    (msg,) = text_rules.text_problems("ltvToCac is 2.7")
    assert "'ltvToCac' is a tool field name" in msg and "ltv to cac of 2.7" in msg
    (msg,) = text_rules.text_problems("overall 6.333333333333333")
    assert "round to one decimal (6.3)" in msg


@pytest.mark.parametrize("op,path", [
    ({"op": "addFinding", "finding": {"id": "f-cfo-x", "text": "ltvToCac is 3.2.",
                                      "dimension": "economics",
                                      "grounding": {"kind": "estimate", "method": "engine run"}}},
     "ops[0].finding.text"),
    ({"op": "addFinding", "finding": {"id": "f-cfo-x", "text": "Payback is 5 months.",
                                      "dimension": "economics",
                                      "grounding": {"kind": "estimate", "method": "cacPaybackMonths run"}}},
     "ops[0].finding.grounding.method"),
])
async def test_propose_patch_refuses_leaks_in_finding_text_and_method(op, path):
    msg = await refused(make_ctx("cfo"), [op])
    assert f"{path}:" in msg and "is a tool field name" in msg
    assert "evidenceIds" not in msg  # no score hint on a text problem


async def test_propose_patch_refuses_leaks_in_score_text():
    ctx = make_ctx()
    first = add("f-market-shops")
    bad = score(rationale="Reachable buyers number in the thousands, overall 6.333333333333333 fits.",
                wouldChange="A registry count would move ltvToCac.")
    msg = await refused(ctx, [first, bad])
    assert "ops[1].rationale" in msg and "6.333333333333333" in msg
    assert "ops[1].wouldChange" in msg and "ltvToCac" in msg
    assert "evidenceIds" in msg  # a score-text problem keeps the score hint


async def test_intake_thesis_and_assumption_text_are_checked():
    ctx = make_ctx("intake")
    msg = await refused(ctx, [
        {"op": "setThesis", "thesis": "Shops pay for delivery at a ltvToCac of 3."},
        {"op": "setAssumption", "assumptionId": "A1", "status": "open",
         "text": "Churn is 0.123456 a month."}])
    assert "ops[0].thesis" in msg and "ops[1].text" in msg


async def test_clean_text_with_names_and_numbers_is_accepted():
    ctx = make_ctx()
    ok = [add("f-market-shops"),
          score(rationale="About 400 shops pay 9.99 euros, 12.5% churn, like PharmGo and YouTube creators.")]
    assert (await propose(ctx, ok))["accepted"] is True


# ---------- ask_founder: cap and wording ----------
async def test_at_most_five_questions_per_persona():
    ctx = make_ctx("redteam")
    for _ in range(5):
        await run_tool("ask_founder", ctx, question(), ["ask_founder"])
    with pytest.raises(ToolError, match=r"already queued 5 questions.*most decision-relevant"):
        await run_tool("ask_founder", ctx, question(), ["ask_founder"])
    assert len(ctx.questions) == 5


async def test_the_cap_counts_per_persona():
    ctx = make_ctx("redteam")
    ctx.questions = [{"by": "cfo"} for _ in range(5)]
    await run_tool("ask_founder", ctx, question(), ["ask_founder"])
    assert len(ctx.questions) == 6


async def test_dimension_key_error_for_a_persona_without_a_dimension_says_what_to_do():
    # D6-B: such a persona may name any of the nine keys, so only a key outside them is refused.
    with pytest.raises(ToolError, match=r"'pricing' is not a dimension key; use one of \['market'.*"
                                        r"you own none, so any of them is allowed.*leave dimensionKey out"):
        await run_tool("ask_founder", make_ctx("redteam"), question(dimensionKey="pricing"), ["ask_founder"])


async def test_finding_with_an_unowned_dimension_says_to_leave_it_out_for_intake():
    ctx = make_ctx("intake")
    msg = await refused(ctx, [add("f-intake-x", "market")])
    assert "you own no dimension, so leave dimension out" in msg


def test_prompt_states_the_plain_words_and_question_rules():
    p = personas.get("cfo").prompt
    assert "Refer to a rubric band by its label" in p and "at most 5 questions" in p
    assert report_v2()["scoringModel"] == 2
