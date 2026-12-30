"""Per-idea fit requirements: plumbing only. No persona is offered the op yet."""

from __future__ import annotations

import pytest
from mye_agents.answers import EvaluateAnswerRequest
from mye_agents.evals import identity_violations, ownership_violations
from mye_agents.fakes import FakeFetcher, FakeReports, FakeSearch
from mye_agents.report_view import ReportView
from mye_agents.skeleton import build_skeleton
from mye_agents.tools.builtin import _enforce_ownership, _loc
from mye_agents.tools.patch_schema import OPS_ITEM_SCHEMA
from mye_agents.tools.registry import ToolContext, ToolError, run_tool
from mye_kit.contracts import ReportPatch
from mye_kit.engine import default_engine
from mye_kit.events import LocalBus
from mye_profile.service import ProfileService
from mye_profile.store import ProfileStore

NEEDS = [
    {"capability": "b2b_sales", "level": "proven", "critical": True, "reason": "Sells to shops"},
    {"capability": "legal", "level": "strong", "critical": True, "reason": "Rental terms"},
    {"capability": "product_eng", "level": "working", "critical": False, "reason": "A booking page"},
]
SCN = {"market": "DE", "funding": "bootstrapped"}


def fit_patch(persona: str) -> ReportPatch:
    return ReportPatch.model_validate(
        {"ideaId": "idea-one", "baseVersion": 1, "author": {"kind": "persona", "id": persona},
         "reason": "because", "ops": [{"op": "setFitRequirements", "requirements": NEEDS}]})


def make_ctx(tmp_path, persona="founder", report=None):
    svc = ProfileService(engine=default_engine, store=ProfileStore(tmp_path / "p.db"))
    return ToolContext(
        run_id="r_1", idea_id="idea-one", user_id="u", persona_id=persona, base_version=1, owns=(),
        publisher=LocalBus(tmp_path), engine=default_engine(), search=FakeSearch(), fetcher=FakeFetcher(),
        reports=FakeReports(report or {"sources": [], "findings": []}), graph=svc.reader())


async def test_engine_coverage_uses_the_reports_requirements(tmp_path):
    ctx = make_ctx(tmp_path, report={"scenario": SCN, "fitRequirements": NEEDS})
    out = await run_tool("engine_coverage", ctx, {}, ["engine_coverage"])
    assert [r["capability"] for r in out["rows"]] == ["b2b_sales", "legal", "product_eng"]
    assert out["requirementsSource"] == "idea"


async def test_engine_coverage_without_requirements_is_the_standard_list(tmp_path):
    ctx = make_ctx(tmp_path, report={"scenario": SCN})
    out = await run_tool("engine_coverage", ctx, {}, ["engine_coverage"])
    assert len(out["rows"]) == 9 and "requirementsSource" not in out


def test_only_intake_passes_ownership(tmp_path):
    allowed = _enforce_ownership(make_ctx(tmp_path, "intake"), fit_patch("intake"))
    assert allowed.ops[0].op == "setFitRequirements"
    for persona in ("founder", "market"):
        with pytest.raises(ToolError, match="only intake"):
            _enforce_ownership(make_ctx(tmp_path, persona), fit_patch(persona))
    patch = fit_patch("founder").dump()
    assert ownership_violations({}, {}, patch) == ["setFitRequirements: only intake"]
    assert ownership_violations({}, {}, fit_patch("intake").dump()) == []


def test_no_persona_is_offered_the_op(tmp_path):
    assert "setFitRequirements" not in {v["properties"]["op"]["const"] for v in OPS_ITEM_SCHEMA["oneOf"]}


async def test_propose_patch_refuses_the_op(tmp_path):
    with pytest.raises(ToolError):
        await run_tool("propose_patch", make_ctx(tmp_path, "intake"),
                       {"reason": "why", "ops": [{"op": "setFitRequirements", "requirements": NEEDS}]},
                       ["propose_patch"])


def test_error_paths_skip_the_union_tag():
    loc = ("ops", 0, "setFitRequirements", "requirements", 1, "level")
    assert _loc(loc, 0) == "ops[0].requirements[1].level"


def test_report_view_replaces_the_list():
    view = ReportView(build_skeleton("idea-one", "A tool that helps teams plan shared work", SCN))
    view.apply_data_ops(fit_patch("intake"), 2)
    assert view.snapshot()["fitRequirements"] == NEEDS


def test_reason_text_is_checked_for_identity_attributes():
    patch = fit_patch("intake").dump()
    patch["ops"][0]["requirements"][0]["reason"] = "Depends on the nationality of the builder"
    assert identity_violations([patch], [], "")


def test_answer_evaluation_accepts_a_report_with_the_field():
    report = build_skeleton("idea-one", "A tool that helps teams plan shared work", SCN)
    report["fitRequirements"] = NEEDS
    model = EvaluateAnswerRequest.model_fields["report"].annotation
    assert model.model_validate(report).dump()["fitRequirements"] == NEEDS
