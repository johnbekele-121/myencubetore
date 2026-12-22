from __future__ import annotations

import json

import jsonschema
import pytest
from mye_agents.fakes import FakeFetcher, FakeGraph, FakeReports, FakeSearch, fake_engine
from mye_agents.tools.patch_schema import OPS_ITEM_SCHEMA, OPS_SCHEMA_BYTES
from mye_agents.tools.registry import REGISTRY, ToolContext, ToolError, run_tool
from mye_kit.engine import EngineClient, LocalTransport
from mye_kit.events import LocalBus

ALL = ["propose_patch"]
EST = {"kind": "estimate", "method": "framing"}
EXAMPLES = [
    {"op": "addFinding", "finding": {"text": "A finding.", "dimension": "market", "grounding": EST}},
    {"op": "removeFinding", "findingId": "f-1"},
    {"op": "setAssumption", "assumptionId": "A1", "status": "open", "text": "Customers pay"},
    {"op": "setThesis", "thesis": "A long enough thesis."},
    {"op": "setScore", "dimension": "market", "score": 5},
    {"op": "adjustScore", "dimension": "market", "delta": 1, "evidence": "e"},
    {"op": "setScenario", "scenario": {"market": "US", "funding": "angel"}},
]
INJECTED = {"op": "addSource", "source": {"id": 1, "title": "t", "publisher": "p", "kind": "docs",
                                          "url": "https://x.test/a", "quote": "invented quote text"}}


def make_ctx(tmp_path, report=None, persona="market", owns=("market",)):
    return ToolContext(
        run_id="r_1", idea_id="idea-one", user_id="u", persona_id=persona, base_version=1, owns=owns,
        publisher=LocalBus(tmp_path), engine=EngineClient(LocalTransport(fake_engine())),
        search=FakeSearch({}), fetcher=FakeFetcher({}),
        reports=FakeReports(report or {"sources": [], "findings": []}), graph=FakeGraph())


def test_schema_self_contained_and_small():
    text = json.dumps(OPS_ITEM_SCHEMA)
    assert "$ref" not in text and "$id" not in text and "$schema" not in text
    assert OPS_SCHEMA_BYTES < 6144


@pytest.mark.parametrize("ex", EXAMPLES, ids=lambda e: e["op"])
def test_example_validates(ex):
    schema = REGISTRY["propose_patch"].input_schema
    jsonschema.validate({"reason": "why", "ops": [ex]}, schema)


async def test_evidence_bad_shapes_rejected_with_hint(tmp_path):
    ctx = make_ctx(tmp_path)
    bad1 = {"op": "addFinding", "claim": "x", "grounding": "estimate", "method": "framing"}
    with pytest.raises(ToolError) as e:
        await run_tool("propose_patch", ctx, {"reason": "r", "ops": [bad1]}, ALL)
    assert "ops[0]" in str(e.value) and "finding" in str(e.value) and '"op":"addFinding"' in str(e.value)
    bad2 = {"op": "addFinding", "finding": {"claim": "x"}}
    with pytest.raises(ToolError) as e:
        await run_tool("propose_patch", ctx, {"reason": "r", "ops": [bad2]}, ALL)
    msg = str(e.value)
    assert "ops[0].finding" in msg and "text" in msg and "Example op" in msg


async def test_unknown_op_lists_choices(tmp_path):
    with pytest.raises(ToolError, match="addFinding"):
        await run_tool("propose_patch", make_ctx(tmp_path), {"reason": "r", "ops": [{"op": "nope"}]}, ALL)


async def test_ids_and_persona_filled(tmp_path):
    ctx = make_ctx(tmp_path, {"sources": [], "findings": [
        {"id": "f-market-0", "persona": "market", "text": "old", "grounding": EST}]})
    f = {"text": "A finding.", "dimension": "market", "grounding": EST}
    ops = [{"op": "addFinding", "finding": f},
           {"op": "addFinding", "finding": {**f, "persona": "cfo", "id": "f-market-1"}},
           {"op": "addFinding", "finding": f}]
    await run_tool("propose_patch", ctx, {"reason": "reason", "ops": ops}, ALL)
    fs = [o.finding for o in ctx.patches[0].ops]
    ids = [x.id for x in fs]
    assert len(set(ids)) == 3 and ids == ["f-market-2", "f-market-1", "f-market-3"]
    assert {x.persona for x in fs} == {"market"}


def test_add_source_not_advertised_to_the_model():
    consts = [v["properties"]["op"]["const"] for v in OPS_ITEM_SCHEMA["oneOf"]]
    assert "addSource" not in consts
    with pytest.raises(jsonschema.ValidationError):
        jsonschema.validate({"reason": "why", "ops": [INJECTED]}, REGISTRY["propose_patch"].input_schema)
