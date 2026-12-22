# ruff: noqa: E501
"""graph_query reads the profile store with tier rules: profile verbatim, private as derived numbers, style out."""

from __future__ import annotations

import json

import pytest
from mye_agents.fakes import FakeFetcher, FakeReports, FakeSearch
from mye_agents.tools.registry import ToolContext, run_tool
from mye_kit.engine import default_engine
from mye_kit.events import LocalBus
from mye_profile.service import ProfileService
from mye_profile.store import ProfileStore

PROFILE_LABEL = "Python in production"
PRIVATE_LABEL, PRIVATE_VALUE = "Net monthly income", 9137
STYLE_LABEL = "Prefers short morning blocks"


def _seed(svc: ProfileService) -> None:
    from mye_profile.models import ExtractedFact

    facts = [
        ExtractedFact(ref="a", text=PROFILE_LABEL, nodeType="Skill", level=3),
        ExtractedFact(ref="b", text=PRIVATE_LABEL, nodeType="Finance", tier="private", value=PRIVATE_VALUE,
                      metric="net_monthly"),
        ExtractedFact(ref="c", text=STYLE_LABEL, nodeType="Preference", tier="style"),
    ]
    for f in svc.store.add_extraction(facts, [], "t", 10, 3, {}):
        svc.store.confirm(f["id"])
    svc.store.add_extraction([ExtractedFact(ref="p", text="Pending Rust skill", nodeType="Skill")], [], "t", 1, 1, {})


@pytest.fixture
def ctx(tmp_path):
    svc = ProfileService(engine=default_engine, store=ProfileStore(tmp_path / "p.db"))
    _seed(svc)
    return ToolContext(
        run_id="r_1", idea_id="shiftplate", user_id="whoever", persona_id="founder", base_version=1,
        owns=("founder",), publisher=LocalBus(tmp_path), engine=default_engine(), search=FakeSearch(),
        fetcher=FakeFetcher(), reports=FakeReports({"sources": []}), graph=svc.reader())


async def test_graph_kind_is_profile_tier_only(ctx):
    out = await run_tool("graph_query", ctx, {"kind": "graph"}, ["graph_query"])
    assert [n["label"] for n in out["nodes"]] == [PROFILE_LABEL]  # confirmed profile-tier only
    assert out["nodes"][0]["tier"] == "profile" and out["nodes"][0]["level"] == 3
    blob = json.dumps(out)
    for hidden in (PRIVATE_LABEL, str(PRIVATE_VALUE), STYLE_LABEL, "Pending Rust"):
        assert hidden not in blob


async def test_context_kind_has_derived_numbers_not_private_values(ctx):
    out = await run_tool("graph_query", ctx, {"kind": "context"}, ["graph_query"])
    blob = json.dumps(out)
    assert [n["label"] for n in out["nodes"]] == [PROFILE_LABEL]
    assert isinstance(out["financeDerived"]["ventureCashPerMonthPln"], int)
    for hidden in (PRIVATE_LABEL, str(PRIVATE_VALUE), STYLE_LABEL):
        assert hidden not in blob
    assert out["coverage"]["planningStyle"] == []  # known idea: engine coverage context is attached


async def test_context_for_unknown_idea_gets_default_requirements(ctx):
    ctx.idea_id = "some-other-idea"
    out = await run_tool("graph_query", ctx, {"kind": "context"}, ["graph_query"])
    assert out["nodes"] and out["coverage"]["graphVersion"] >= 1


async def test_engine_coverage_sees_only_the_agent_graph(ctx):
    seen = {}

    class Spy:
        def call(self, op, inp):
            seen.update(inp)
            return {}
    ctx.engine = Spy()
    ctx.reports = FakeReports({"scenario": {"market": "US", "funding": "angel"}})
    await run_tool("engine_coverage", ctx, {}, ["engine_coverage"])
    assert {n["tier"] for n in seen["graph"]["nodes"]} == {"profile"}
    assert seen["idea"] == "shiftplate" and seen["scenario"] == {"market": "US", "funding": "angel"}


async def test_engine_coverage_runs_against_the_real_engine_for_any_idea(ctx):
    ctx.idea_id = "brand-new-idea"
    ctx.reports = FakeReports({"scenario": {"market": "DE", "funding": "vc"}})
    out = await run_tool("engine_coverage", ctx, {}, ["engine_coverage"])
    caps = {r["capability"] for r in out["rows"]}
    assert {"product_eng", "fundraising"} <= caps and "domain_food" not in caps
    assert 0 <= out["founderFit"] <= 10


async def test_empty_store_is_fine(tmp_path):
    svc = ProfileService(engine=default_engine, store=ProfileStore(tmp_path / "e.db"))
    c = ToolContext(run_id="r", idea_id="shiftplate", user_id="u", persona_id="founder", base_version=1,
                    owns=(), publisher=LocalBus(tmp_path), engine=default_engine(), search=FakeSearch(),
                    fetcher=FakeFetcher(), reports=FakeReports({}), graph=svc.reader())
    out = await run_tool("graph_query", c, {"kind": "graph"}, ["graph_query"])
    assert out["nodes"] == [] and out["edges"] == []
