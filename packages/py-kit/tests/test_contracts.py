"""Pydantic models must dump to payloads the JSON Schemas accept (guards drift)."""

from jsonschema import Draft202012Validator
from mye_kit import schemas
from mye_kit.contracts import (
    AddFinding,
    BuilderGraph,
    CitedGrounding,
    Dimension,
    Edge,
    EstimateGrounding,
    Finding,
    InternalEventBatch,
    Node,
    PatchAuthor,
    PersonaSpec,
    RejectedPatch,
    Report,
    ReportPatch,
    RunStartRequest,
    RunStartResponse,
    RunStatus,
    Scenario,
    SetAssumption,
    SetThesis,
    Source,
    UiAction,
)
from mye_kit.events import LocalBus

RAW = "Hospital canteens sell surplus to night staff."


def sample_report() -> Report:
    return Report(
        idea_id="shiftplate", version=1, scenario=Scenario(market="PL", funding="bootstrapped"),
        thesis="Hospital canteens sell end-of-shift surplus to night staff.",
        dimensions=[Dimension(key="competition", label="Competition", weight=1.25, score=6.5, owner="intel")],
        findings=[Finding(id="finding:compliance:0", persona="compliance", text="Allergen info required.",
                          grounding=CitedGrounding(source_ids=[8]), markets=["PL"])],
        assumptions=[{"id": "A3", "text": "Caterer pays a site fee", "status": "open"}],
        sources=[Source(id=8, title="Regulation (EU) No 1169/2011", publisher="EUR-Lex", kind="regulation",
                        url="https://eur-lex.europa.eu/eli/reg/2011/1169/oj")],
    )


def test_report_matches_schema():
    assert schemas.errors("report", sample_report().dump()) == []


def test_patch_matches_schema():
    p = ReportPatch(
        idea_id="shiftplate", base_version=1,
        author=PatchAuthor(kind="persona", id="compliance", run_id="r1"),
        reason="Add allergen finding",
        ops=[AddFinding(finding=Finding(id="finding:compliance:1", persona="compliance",
                                        text="Insurance quote.",
                                        grounding=EstimateGrounding(method="broker benchmark"))),
             SetAssumption(assumption_id="A4", status="pass")],
    )
    assert schemas.errors("patch", p.dump()) == []


def test_schema_rejects_ungrounded_finding():
    bad = sample_report().dump()
    bad["findings"][0]["grounding"] = {"kind": "vibes"}
    assert schemas.errors("report", bad)


def test_graph_and_ui_action_and_persona():
    g = BuilderGraph(user_id="u1", nodes=[Node(id="me", type="Person", label="Example builder", src="test")],
                     edges=[Edge(s="me", rel="HAS_SKILL", t="s_py")])
    assert schemas.errors("graph", g.dump()) == []
    ua = UiAction(step=0, kind="click", anchor="finding:compliance:0", label="finding CA-1")
    assert schemas.errors("ui-action", ua.dump()) == []
    ps = PersonaSpec(id="cfo", name="Financial Modeler", initials="FM", wave=2,
                     tier="standard", mandate="Unit economics.", owns=["economics"],
                     tools=["engine_finance"], output="dossier")
    assert schemas.errors("persona", ps.dump()) == []


def test_events_match_schema():
    bus = LocalBus()
    bus.publish("r1", "run.started", mode="pipeline", agents=["intake"])
    bus.publish("r1", "tool.call", agentId="cfo", callId="c1", tool="engine_finance", summary="finance.plan")
    bus.publish("r1", "run.done", tokensIn=10, tokensOut=5, costUsd=0.001)
    for ev in bus.events:
        assert schemas.errors("events", ev) == [], ev
    assert [e["seq"] for e in bus.events] == [0, 1, 2]


def test_new_patch_ops_and_event_fields_match_schema():
    p = ReportPatch(
        idea_id="shiftplate", base_version=1,
        author=PatchAuthor(kind="persona", id="intake"), reason="Seed thesis",
        ops=[SetThesis(thesis="Hospital canteens sell surplus to night staff."),
             SetAssumption(assumption_id="A5", status="open", text="Caterer pays a site fee")],
    )
    assert schemas.errors("patch", p.dump()) == []
    bus = LocalBus()
    bus.publish("r1", "agent.done", agentId="cfo", durationMs=5, ok=False, error="timeout")
    bus.publish("r1", "run.done", tokensIn=1, tokensOut=1, costUsd=0.0, failed=["cfo"], costKnown=False)
    for ev in bus.events:
        assert schemas.errors("events", ev) == [], ev


def def_errors(name: str, payload):
    """Validate against a $def of runs.schema.json."""
    ref = {"$ref": f"{schemas.BASE_URI}runs.schema.json#/$defs/{name}"}
    v = Draft202012Validator(ref, registry=schemas._registry())
    return [e.message for e in v.iter_errors(payload)]


def _start(**kw):
    base = {"ideaId": "shiftplate", "raw": RAW, "scenario": {"market": "PL", "funding": "angel"}}
    return {**base, **kw}


def test_run_start_request_round_trip_and_rejections():
    req = RunStartRequest(idea_id="shiftplate", raw=RAW, scenario=Scenario(market="PL", funding="angel"),
                          personas=["market", "cfo"])
    d = req.dump()
    assert def_errors("RunStartRequest", d) == []
    assert RunStartRequest.model_validate(d).dump() == d
    assert def_errors("RunStartRequest", _start(raw="short"))
    assert def_errors("RunStartRequest", _start(ideaId="Bad Id"))
    assert def_errors("RunStartRequest", _start(personas=["wizard"]))
    assert def_errors("RunStartRequest", _start(personas=[]))


def test_run_status_response_batch_and_rejected():
    assert def_errors("RunStartResponse", RunStartResponse(run_id="r1", idea_id="shiftplate").dump()) == []
    st = RunStatus(run_id="r1", idea_id="shiftplate", state="done", started_at="2026-01-01T00:00:00.000Z",
                   ended_at="2026-01-01T00:01:00.000Z", version=2,
                   rejected=[RejectedPatch(persona="cfo", error="stale")],
                   tokens_in=1, tokens_out=2, cost_usd=0.1, cost_known=True)
    assert def_errors("RunStatus", st.dump()) == []
    bus = LocalBus()
    bus.publish("r1", "run.done", tokensIn=1, tokensOut=1, costUsd=0.0,
                rejected=[RejectedPatch(persona="cfo", error="stale").dump()])
    assert schemas.errors("events", bus.events[0]) == []
    batch = InternalEventBatch(events=bus.events)
    assert def_errors("InternalEventBatch", batch.dump()) == []
    assert def_errors("InternalEventBatch", {"events": []})
    bad = dict(bus.events[0], rejected=[{"persona": "nobody", "error": "x"}])
    assert schemas.errors("events", bad)


def test_run_start_request_schema_and_pydantic_agree():
    from pydantic import ValidationError

    cases = [
        _start(),
        _start(personas=["market", "cfo"]),
        _start(personas=["market", "market"]),
        _start(personas=[]),
        _start(personas=["wizard"]),
        _start(raw="short"),
        _start(raw="x" * 4001),
        _start(ideaId="Bad Id"),
        _start(ideaId="ab"),
        _start(extra=1),
        _start(scenario={"market": "PL"}),
        {"raw": RAW, "scenario": {"market": "PL", "funding": "angel"}},
    ]
    for payload in cases:
        schema_ok = def_errors("RunStartRequest", payload) == []
        try:
            RunStartRequest.model_validate(payload)
            model_ok = True
        except ValidationError:
            model_ok = False
        assert schema_ok == model_ok, payload
