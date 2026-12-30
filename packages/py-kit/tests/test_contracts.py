"""Pydantic models must dump to payloads the JSON Schemas accept (guards drift)."""

import json
from pathlib import Path
from typing import get_args

import pytest
from jsonschema import Draft202012Validator
from mye_kit import schemas
from mye_kit.contracts import (
    AddFinding,
    BuilderGraph,
    CapabilityId,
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
    SetFitRequirements,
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


def test_fit_requirements_match_schema_and_stay_optional():
    req = {"capability": "legal", "level": "strong", "critical": True, "reason": "Contracts with sites"}
    plain = sample_report()
    assert "fitRequirements" not in plain.dump()
    report = Report.model_validate({**plain.dump(), "fitRequirements": [req] * 3})
    assert report.dump()["fitRequirements"] == [req] * 3
    assert schemas.errors("report", report.dump()) == []
    patch = ReportPatch(idea_id="shiftplate", base_version=1, author=PatchAuthor(kind="persona", id="intake"),
                        reason="List what the idea needs", ops=[SetFitRequirements(requirements=[req] * 3)])
    assert schemas.errors("patch", patch.dump()) == []
    assert ReportPatch.model_validate(patch.dump()) == patch
    for bad in ({**req, "capability": "telepathy"}, {**req, "level": "idea"}, {**req, "note": "x"}):
        with pytest.raises(ValueError):
            SetFitRequirements(requirements=[bad, req, req])
        assert schemas.errors("report", {**plain.dump(), "fitRequirements": [bad, req, req]})
    for items in ([req] * 2, [req] * 13):
        with pytest.raises(ValueError):
            SetFitRequirements(requirements=items)
        assert schemas.errors("report", {**plain.dump(), "fitRequirements": items})


def test_capability_ids_equal_the_ontology():
    ontology = json.loads(
        (Path(__file__).parents[3] / "engines/graph-engine/data/ontology.json").read_text(encoding="utf-8"))
    enum = schemas.load_schema("report")["$defs"]["CapabilityId"]["enum"]
    assert set(enum) == set(ontology["capabilities"]) == set(get_args(CapabilityId))
    assert len(enum) == 16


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
                     tools=["engine_unit_economics"], output="dossier")
    assert schemas.errors("persona", ps.dump()) == []


def test_events_match_schema():
    bus = LocalBus()
    bus.publish("r1", "run.started", mode="pipeline", agents=["intake"])
    bus.publish("r1", "tool.call", agentId="cfo", callId="c1", tool="engine_unit_economics",
                summary="finance.unitEconomics")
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


# ---------- settings ----------
FAKE_KEY = "sk-test-0000000000000000"


def settings_errors(name: str, payload):
    ref = {"$ref": f"{schemas.BASE_URI}settings.schema.json#/$defs/{name}"}
    v = Draft202012Validator(ref, registry=schemas._registry())
    return [e.message for e in v.iter_errors(payload)]


def _route(**kw):
    return {"providerId": "anthropic", "model": "m1", "fallbacks": [], **kw}


def _tiers():
    deep = _route(fallbacks=[{"providerId": "openai", "model": "m2"}])
    return {"fast": _route(), "standard": _route(), "deep": deep}


def _provider(**kw):
    base = {"id": "my-proxy", "name": "Proxy", "protocol": "openai", "baseUrl": "https://example.com/v1",
            "hasKey": True, "keyLast4": "0000", "headers": ["X-Org"],
            "models": [{"id": "m1", "tools": "native", "streaming": True, "priceIn": 1.5, "priceOut": 3}],
            "toolMode": "auto", "status": {"ok": True, "checkedAt": "2026-01-01T00:00:00.000Z"}}
    return {**base, **kw}


def _settings(**kw):
    base = {"providers": [_provider()], "tiers": _tiers(),
            "limits": {"maxConcurrency": 5, "dailyTokenBudget": 0, "maxRuns": 2},
            "search": {"backend": "native", "hasKey": False},
            "source": {"providers": "saved", "tiers": "env", "limits": "default", "search": "default"}}
    return {**base, **kw}


def _w(**kw):
    base = {"id": "my-proxy", "name": "Proxy", "protocol": "openai", "baseUrl": "https://example.com/v1"}
    return {**base, **kw}


def _agree(name, model, cases):
    from pydantic import ValidationError

    for payload in cases:
        schema_ok = settings_errors(name, payload) == []
        try:
            model.model_validate(payload)
            model_ok = True
        except ValidationError:
            model_ok = False
        assert schema_ok == model_ok, (name, payload)


def test_settings_defs_schema_and_pydantic_agree():
    from mye_kit.contracts import (
        Limits,
        ModelInfo,
        Provider,
        ProviderTestResult,
        ProviderWrite,
        Search,
        SearchWrite,
        Settings,
        TierMap,
    )

    _agree("ModelInfo", ModelInfo, [
        {"id": "m", "tools": "json", "streaming": False}, {"id": "m", "tools": "x", "streaming": False},
        {"id": "m", "tools": "json", "streaming": False, "priceIn": -1},
        {"id": "m", "tools": "json"}, {"id": "m", "tools": "json", "streaming": True, "extra": 1},
    ])
    _agree("Provider", Provider, [
        _provider(), _provider(protocol="grpc"), _provider(apiKey=FAKE_KEY),
        _provider(headers={"X-Org": "v"}),
        _provider(id="X"), _provider(hasKey=None), _provider(keyLast4="12345"),
        _provider(status={"ok": True}),
    ])
    _agree("TierMap", TierMap, [
        _tiers(), {**_tiers(), "extra": _route()}, {"fast": _route()},
        {**_tiers(), "fast": _route(fallbacks=[{"providerId": "ab", "model": "m"}] * 4)},
        {**_tiers(), "fast": {"providerId": "anthropic", "model": "m"}},
    ])
    _agree("Limits", Limits, [
        {"maxConcurrency": 5, "dailyTokenBudget": 0, "maxRuns": 2},
        {"maxConcurrency": 0, "dailyTokenBudget": 0, "maxRuns": 2},
        {"maxConcurrency": 21, "dailyTokenBudget": 0, "maxRuns": 2},
        {"maxConcurrency": 5, "dailyTokenBudget": -1, "maxRuns": 2},
        {"maxConcurrency": 5, "dailyTokenBudget": 0, "maxRuns": 6},
    ])
    _agree("Search", Search, [
        {"backend": "brave", "hasKey": True, "keyLast4": "0000"}, {"backend": "bing", "hasKey": True},
        {"backend": "off", "hasKey": False, "apiKey": FAKE_KEY},
    ])
    _agree("Settings", Settings, [
        _settings(), _settings(source={"providers": "saved"}), _settings(apiKey=FAKE_KEY),
        _settings(providers=[_provider()] * 11), _settings(providers=[_provider(apiKey=FAKE_KEY)]),
    ])
    _agree("ProviderWrite", ProviderWrite, [
        _w(), _w(apiKey=FAKE_KEY), _w(apiKey="short"), _w(apiKey="x" * 513), _w(id="A"), _w(id="a"),
        _w(baseUrl="http://example.com"), _w(baseUrl="http://localhost:11434/v1"),
        _w(baseUrl="http://127.0.0.1:8080"), _w(baseUrl="http://localhost.evil.com"),
        _w(baseUrl="ftp://example.com"), _w(baseUrl="https://"),
        _w(headers={"X-Org": "v"}), _w(headers={"bad name": "v"}),
        _w(headers={f"H{i}": "v" for i in range(11)}), _w(headers={"X-Org": 1}),
        _w(toolMode="json", models=[{"id": "m", "tools": "json", "streaming": True}]),
        _w(toolMode="weird"), _w(key=FAKE_KEY),
    ])
    _agree("SearchWrite", SearchWrite, [
        {"backend": "tavily", "apiKey": FAKE_KEY}, {"backend": "tavily", "apiKey": "short"},
        {"apiKey": FAKE_KEY},
        {"backend": "native"},
    ])
    _agree("ProviderTestResult", ProviderTestResult, [
        {"ok": True, "models": [], "latencyMs": 12},
        {"ok": False, "models": [], "latencyMs": 1, "error": {"code": "auth", "message": "bad key"}},
        {"ok": False, "models": [], "latencyMs": 1, "error": {"code": "weird", "message": "x"}},
        {"ok": False, "models": [], "latencyMs": 1, "error": {"code": "auth", "message": "x" * 301}},
        {"ok": True, "models": [], "latencyMs": -1}, {"ok": True, "models": []},
    ])
    _agree("TierMapWrite", TierMap, [_tiers(), {"fast": _route()}])
    _agree("LimitsWrite", Limits, [{"maxConcurrency": 5, "dailyTokenBudget": 0, "maxRuns": 2},
                                   {"maxConcurrency": 0, "dailyTokenBudget": 0, "maxRuns": 2}])


def test_provider_write_never_shows_key_unless_revealed():
    from mye_kit.contracts import ProviderWrite, SearchWrite

    pw = ProviderWrite.model_validate(_w(apiKey=FAKE_KEY, headers={"X-Org": "hdr-secret-value"}))
    for text in (repr(pw), str(pw), str(pw.model_dump(mode="json")), str(pw.model_dump()),
                 pw.model_dump_json(), str(pw.dump())):
        assert FAKE_KEY not in text and "hdr-secret-value" not in text
    assert "apiKey" not in pw.dump()
    assert pw.dump(reveal_key=True)["apiKey"] == FAKE_KEY
    assert pw.reveal_key() == FAKE_KEY
    assert settings_errors("ProviderWrite", pw.dump(reveal_key=True)) == []
    assert settings_errors("ProviderWrite", pw.dump()) == []
    sw = SearchWrite.model_validate({"backend": "brave", "apiKey": FAKE_KEY})
    assert FAKE_KEY not in repr(sw) and FAKE_KEY not in str(sw.dump())
    assert sw.dump(reveal_key=True)["apiKey"] == FAKE_KEY


def test_read_models_have_no_key_field():
    from mye_kit.contracts import Provider, Search, Settings

    for m in (Provider, Search, Settings):
        assert not {n for n in m.model_fields if "key" in n and n not in ("key_last4", "has_key")}, m


def test_run_error_cancelled_validates():
    bus = LocalBus()
    bus.publish("r1", "run.error", code="cancelled", message="Run cancelled by user")
    assert schemas.errors("events", bus.events[0]) == []
    st = RunStatus(run_id="r1", idea_id="shiftplate", state="error", started_at="2026-01-01T00:00:00.000Z",
                   error={"code": "cancelled", "message": "cancelled"})
    assert def_errors("RunStatus", st.dump()) == []
    assert schemas.errors("events", dict(bus.events[0], code="nope"))


def test_settings_review_hardening_agrees_and_never_leaks_keys():
    from mye_kit.contracts import Limits, Provider, ProviderWrite
    from pydantic import ValidationError

    fake = "sk-test-0000000000000000"
    _agree("ProviderWrite", ProviderWrite, [
        _w(baseUrl="https://user:pw@example.com/v1"),       # credentials in the authority
        _w(baseUrl="https://evil.com@good.com"),
        _w(baseUrl="http://[::1]:8080/v1"),                  # loopback v6 allowed
        _w(baseUrl="http://localhost@evil.com"),
        _w(baseUrl="https://example.com"),
        _w(headers={"X-Org": "line\r\nInjected: 1"}),        # CR/LF
        _w(headers={"X-Org": ""}),
        _w(headers={"X-Org": "acme"}),
    ])
    _agree("Provider", Provider, [_provider(baseUrl="https://u:p@example.com"), _provider()])
    _agree("Limits", Limits, [{}, {"maxConcurrency": 3}, {"maxConcurrency": 0}])
    assert Limits.model_validate({}).max_concurrency == 5

    # duplicate header names (case-insensitive) are refused
    try:
        ProviderWrite.model_validate(_w(headers={"X-Org": "a", "x-org": "b"}))
        raise AssertionError("duplicate header names accepted")
    except ValidationError:
        pass

    # validation errors never carry the rejected input
    for bad in (_w(apiKey="qzqzq"), _w(apiKey=fake, baseUrl="ftp://x"), {**_w(), "apikey": fake}):
        try:
            ProviderWrite.model_validate(bad)
            raise AssertionError("invalid payload accepted")
        except ValidationError as e:
            # str() hides inputs; errors() and json() need include_input=False
            for text in (str(e), repr(e.errors(include_input=False)), e.json(include_input=False)):
                assert fake not in text and "qzqzq" not in text


def test_run_done_questions_validate_against_schema():
    bus = LocalBus()
    q = {"by": "customer", "dimension": "customer", "question": "Who pays first?", "why": "No buyer named",
         "rubric": ["a", "b", "c", "d"]}
    ev = bus.publish("r1", "run.done", tokensIn=1, tokensOut=1, costUsd=0.0, questions=[q])
    assert schemas.errors("events", ev) == []
    short = [{**q, "rubric": ["a"]}]
    bad = bus.publish("r1", "run.done", tokensIn=1, tokensOut=1, costUsd=0.0, questions=short)
    assert schemas.errors("events", bad)


def test_def_errors_helper_resolves_defs_and_cross_file_refs():
    assert schemas.def_errors("runs", "RunStartResponse", {"runId": "r1", "ideaId": "shiftplate"}) == []
    assert schemas.def_errors("runs", "RunStartResponse", {"runId": "r1"})
    assert schemas.def_errors("profile", "Error", {"error": {"code": "not_found", "message": "x"}}) == []
    bad = {"graphVersion": 0, "nodes": [], "edges": [], "financeDerived": {}}
    assert schemas.def_errors("profile", "AgentContext", bad)


def _ideas_errors(name: str, payload):
    ref = {"$ref": f"{schemas.BASE_URI}ideas.schema.json#/$defs/{name}"}
    v = Draft202012Validator(ref, registry=schemas._registry())
    return [e.message for e in v.iter_errors(payload)]


def test_idea_digest_models_agree_with_schema():
    from mye_kit.contracts import IdeaDigest, IdeaDigestRequest, IdeaUpdate

    d = IdeaDigest(title="Cargo-bike rental", summary="Hourly cargo bikes for city couriers.")
    assert _ideas_errors("IdeaDigest", d.dump()) == []
    assert IdeaDigest.model_validate(d.dump()) == d
    assert _ideas_errors("IdeaDigestRequest", IdeaDigestRequest(raw="x" * 10).dump()) == []
    assert _ideas_errors("IdeaUpdate", IdeaUpdate(title="New name").dump()) == []
    for bad in ({"title": "x" * 81, "summary": "x" * 10}, {"title": "abc", "summary": "x" * 10, "extra": 1}):
        assert _ideas_errors("IdeaDigest", bad)
        with pytest.raises(ValueError):
            IdeaDigest.model_validate(bad)
    with pytest.raises(ValueError):
        IdeaUpdate()
    assert _ideas_errors("IdeaUpdate", {})


# ---------- engine defs ----------
def engine_errors(name: str, payload):
    ref = {"$ref": f"{schemas.BASE_URI}engine.schema.json#/$defs/{name}"}
    v = Draft202012Validator(ref, registry=schemas._registry())
    return [e.message for e in v.iter_errors(payload)]


_UE = {"currency": "USD", "unitPrice": 20, "unitVariableCost": 4, "customers": 500, "cacPerCustomer": 60,
       "monthlyChurn": 0.05, "fixedCostsMonthly": 3000}


@pytest.mark.parametrize(
    "patch",
    [
        {}, {"label": "base", "upfrontCapex": 100, "unitsPerCustomerMonthly": 2},
        {"monthlyChurn": 0}, {"monthlyChurn": 1.5}, {"monthlyChurn": 1}, {"unitVariableCost": -1},
        {"currency": "usd"}, {"unitPrice": 0}, {"customers": 1.5}, {"surprise": 1}, {"label": "x" * 81},
    ],
)
def test_unit_economics_input_pydantic_and_schema_agree(patch):
    from mye_kit.contracts import UnitEconomicsInput
    from pydantic import ValidationError

    payload = {**_UE, **patch}
    schema_ok = engine_errors("UnitEconomicsInput", payload) == []
    try:
        UnitEconomicsInput.model_validate(payload)
        model_ok = True
    except ValidationError:
        model_ok = False
    assert schema_ok == model_ok, payload


def test_unit_economics_output_and_overall_match_schema():
    from mye_kit.contracts import OverallOutput, UnitEconomicsOutput

    out = UnitEconomicsOutput(
        currency="USD", contribution_per_unit=16, contribution_margin_pct=80,
        contribution_per_customer_monthly=16, customer_lifetime_months=20, ltv=320, ltv_to_cac=None,
        cac_payback_months=None, break_even_customers=None, monthly_profit_at_volume=-100,
        capex_payback_months=None, warnings=["below_break_even"],
    )
    d = out.dump()
    assert d["ltvToCac"] is None and "label" not in d
    assert engine_errors("UnitEconomicsOutput", d) == []
    for verdict in ("go", "conditional", "no-go", "incomplete"):
        o = OverallOutput(overall=6.0, verdict=verdict, assessed=7, total=9)
        assert engine_errors("OverallOutput", o.dump()) == []
    assert engine_errors("OverallOutput", {"overall": 1, "verdict": "maybe", "assessed": 1, "total": 1})


def test_dimension_assessed_roundtrips_and_is_optional():
    d = Dimension(key="market", label="Market", weight=1, score=5, owner="intel")
    assert "assessed" not in d.dump()
    d2 = Dimension(key="market", label="Market", weight=1, score=5, owner="intel", assessed=False)
    assert d2.dump()["assessed"] is False
    assert schemas.errors("report", {**sample_report().dump(), "dimensions": [d2.dump()]}) == []


def test_engine_ops_match_schema_enum():
    from mye_kit.contracts import ENGINE_OPS

    assert "finance.unitEconomics" in ENGINE_OPS
    assert sorted(ENGINE_OPS) == sorted(schemas.load_schema("engine")["properties"]["op"]["enum"])


# ---------- idea intake ----------
def _runs_errors(name: str, payload):
    return schemas.def_errors("runs", name, payload)


def test_intake_models_agree_with_schema():
    from mye_kit.contracts import (
        Idea,
        IdeaBrief,
        IdeaCreate,
        IntakeAnswer,
        IntakeAnswerRequest,
        IntakeExchange,
        IntakeOption,
        IntakeQuestion,
        IntakeState,
        IntakeTurnRequest,
        IntakeTurnResponse,
        PartialScenario,
    )

    brief = IdeaBrief(problem="Couriers cannot afford cargo bikes", payer="unknown", why_now="unknown")
    assert _ideas_errors("IdeaBrief", brief.dump()) == []
    assert IdeaBrief.model_validate(brief.dump()) == brief
    assert brief.dump()["whyNow"] == "unknown"

    opt = IntakeOption(value="couriers", label="Couriers", description="Independent riders")
    questions = [
        IntakeQuestion(id="q1", field="customer", text="Who rents the bikes?", kind=k,
                       options=[opt] if k in ("single", "multi") else [], allow_other=True,
                       why="Sets segment")
        for k in ("single", "multi", "text", "country")
    ]
    for q in questions:
        assert _ideas_errors("IntakeQuestion", q.dump()) == []
        assert IntakeQuestion.model_validate(q.dump()) == q
    ans = IntakeAnswer(question_id="q1", selected=["couriers"])
    ex = IntakeExchange(question=questions[0], answer=ans)
    assert _ideas_errors("IntakeExchange", ex.dump()) == []
    scenario = PartialScenario(market="PL")
    raw = "Cargo-bike rental for city couriers"
    req = IntakeTurnRequest(raw=raw, scenario=scenario, brief=brief, exchanges=[ex], finish=True)
    assert _ideas_errors("IntakeTurnRequest", req.dump()) == []
    resp = IntakeTurnResponse(status="ask", questions=questions[:3], brief=brief, scenario=scenario,
                              missing=["customer", "market"], note="Short note")
    assert _ideas_errors("IntakeTurnResponse", resp.dump()) == []
    assert IntakeTurnResponse.model_validate(resp.dump()) == resp
    assert _ideas_errors("IntakeAnswerRequest", IntakeAnswerRequest().dump()) == []
    state = IntakeState(idea_id="cargo-bikes", status="none", brief=IdeaBrief(), scenario=PartialScenario(),
                        missing=[], exchanges=[], asked=0, max_questions=8)
    assert _ideas_errors("IntakeState", state.dump()) == []
    idea = Idea(id="cargo-bikes", user_id="u1", raw=raw, stage="dd", current_version=0,
                created_at="2026-01-01T00:00:00.000Z", intake_status="ready", brief=brief)
    assert _ideas_errors("Idea", idea.dump()) == []
    assert _ideas_errors("IdeaCreate", IdeaCreate(copy_of="cargo-bikes").dump()) == []


def test_intake_rejections_agree():
    from mye_kit.contracts import IdeaCreate, IntakeAnswer, IntakeTurnResponse, RunCreateRequest

    assert _ideas_errors("IntakeAnswer", {"questionId": "q1"})
    with pytest.raises(ValueError):
        IntakeAnswer(question_id="q1")
    assert _ideas_errors("IdeaCreate", {})
    with pytest.raises(ValueError):
        IdeaCreate()
    bad = {"ideaId": "cargo-bikes", "raw": "Cargo-bike rental for city couriers"}
    assert _runs_errors("RunCreateRequest", bad)
    with pytest.raises(ValueError):
        RunCreateRequest.model_validate(bad)
    dup = {"status": "ask", "questions": [], "brief": {}, "scenario": {}, "missing": ["customer", "customer"]}
    assert _ideas_errors("IntakeTurnResponse", dup)
    with pytest.raises(ValueError):
        IntakeTurnResponse.model_validate(dup)


def test_run_start_request_brief_optional():
    from mye_kit.contracts import IdeaBrief

    base = {"ideaId": "cargo-bikes", "raw": "Cargo-bike rental for city couriers",
            "scenario": {"market": "PL", "funding": "angel"}}
    assert _runs_errors("RunStartRequest", base) == []
    with_brief = {**base, "brief": {"problem": "unknown"}}
    assert _runs_errors("RunStartRequest", with_brief) == []
    assert RunStartRequest.model_validate(with_brief).dump() == with_brief
    assert RunStartRequest.model_validate(base).brief is None
    assert IdeaBrief(problem="unknown").dump() == {"problem": "unknown"}
    assert _runs_errors("RunStartRequest", {**base, "brief": {"nope": "x"}})


# ---------- scoring model (ADR 0002) ----------
def _engine_def_errors(name: str, payload):
    return schemas.def_errors("engine", name, payload)


def test_old_documents_still_validate_and_load():
    """A report, patch and version summary stored before the scoring model (no new fields)."""
    from mye_kit.contracts import AdjustScore, SetScore, VersionSummary

    old = sample_report().dump()
    for k in ("scoringModel",):
        assert k not in old
    assert schemas.errors("report", old) == []
    again = Report.model_validate(old)
    assert again.scoring_model is None and again.findings[0].answer is None
    assert again.dimensions[0].evidence_ids is None and "rationale" not in again.dump()["dimensions"][0]
    old_patch = {
        "ideaId": "cargo-bike-rental", "baseVersion": 1, "author": {"kind": "persona", "id": "cfo"},
        "reason": "Margin check",
        "ops": [{"op": "adjustScore", "dimension": "economics", "delta": -1, "evidence": "Founder answer q3"},
                {"op": "setScore", "dimension": "market", "score": 5.5}],
    }
    assert schemas.errors("patch", old_patch) == []
    p = ReportPatch.model_validate(old_patch)
    assert isinstance(p.ops[0], AdjustScore) and p.ops[0].evidence == "Founder answer q3"
    assert isinstance(p.ops[1], SetScore) and p.ops[1].rationale is None
    assert p.dump()["ops"][0] == {**old_patch["ops"][0], "delta": -1.0}
    assert not {"rationale", "evidenceIds", "wouldChange"} & set(p.dump()["ops"][1])
    summary = {"version": 3, "author": "founder:local", "reason": "edit", "overall": 6.3,
               "createdAt": "2026-12-22T10:00:00.000Z"}
    assert schemas.def_errors("report", "VersionSummary", summary) == []
    assert VersionSummary.model_validate(summary).dump() == summary


def test_new_score_fields_agree_with_schema():
    from mye_kit.contracts import AdjustScore, SetScore
    from pydantic import ValidationError

    full = dict(rationale="Meets the Solid local band criteria.", evidence_ids=["f-market-count"],
                would_change="A dataset count")
    ops = [SetScore(dimension="market", score=6, **full), AdjustScore(dimension="market", delta=1, **full),
           AdjustScore(dimension="market", delta=1, evidence_ids=["f1"])]
    p = ReportPatch(
        idea_id="cargo-bike-rental", base_version=1, author=PatchAuthor(kind="persona", id="market"),
        reason="score", ops=ops,
    )
    d = p.dump()
    assert d["ops"][0]["evidenceIds"] == ["f-market-count"]
    assert d["ops"][0]["wouldChange"] == "A dataset count"
    assert "evidence" not in d["ops"][2]
    assert schemas.errors("patch", d) == []
    for bad in ({"rationale": "ab"}, {"rationale": "x" * 601}, {"would_change": "x" * 241},
                {"evidence_ids": [f"f{i}" for i in range(13)]}, {"evidence_ids": ["f1", "f1"]}):
        with pytest.raises(ValidationError):
            SetScore(dimension="market", score=6, **bad)
        camel = {"evidence_ids": "evidenceIds", "would_change": "wouldChange"}
        extra = {camel.get(k, k): v for k, v in bad.items()}
        payload = {"op": "setScore", "dimension": "market", "score": 6, **extra}
        assert schemas.errors("patch", {**d, "ops": [payload]}), bad


def test_report_scoring_model_dimension_and_finding_answer_agree_with_schema():
    from mye_kit.contracts import FindingAnswer
    from pydantic import ValidationError

    r = sample_report()
    r.scoring_model = 2
    r.dimensions[0] = Dimension(
        key="competition", label="Competition", weight=1, score=6, owner="intel", assessed=True,
        rationale="Meets the band.", evidence_ids=["f1"], would_change="More",
    )
    r.findings[0].answer = FindingAnswer(question_id="q-1", verdict="partial")
    d = r.dump()
    assert d["scoringModel"] == 2
    assert d["findings"][0]["answer"] == {"questionId": "q-1", "verdict": "partial"}
    assert schemas.errors("report", d) == []
    assert Report.model_validate(d).dump() == d
    with pytest.raises(ValidationError):
        FindingAnswer(question_id="q-1", verdict="rejected")
    with pytest.raises(ValidationError):
        Report.model_validate({**d, "scoringModel": 1})
    assert schemas.errors("report", {**d, "scoringModel": 1})


ASSESSMENT = {
    "model": 2, "lens": "bootstrapped", "gate": 6.5, "overall": 7.6111, "verdict": "no-go",
    "confidence": "high",
    "assessed": 9, "total": 9,
    "dimensions": [
        {"key": "customer", "assessed": True, "score": 3, "band": 2, "weightPoints": 3, "weightShare": 0.1667,
         "core": True, "confidence": "high",
         "evidence": {"citedSources": 3, "graphFindings": 0, "estimates": 0, "acceptedAnswers": 0}},
        {"key": "regulatory", "assessed": True, "score": 7, "band": 4, "weightPoints": 1,
         "weightShare": 0.0556, "core": True, "confidence": "medium",
         "evidence": {"citedSources": 1, "graphFindings": 0, "estimates": 2, "acceptedAnswers": 0},
         "nextLevel": {"level": "high", "alternatives": [{"citedSources": 2},
                                                          {"citedSources": 1, "acceptedAnswers": 1}]}},
        {"key": "gtm", "assessed": False, "score": 5, "weightPoints": 2, "weightShare": 0.1111, "core": False,
         "confidence": "low",
         "evidence": {"citedSources": 0, "graphFindings": 0, "estimates": 0, "acceptedAnswers": 0}},
    ],
    "dealbreakers": [{"dimension": "customer", "score": 3, "confidence": "high"}],
    "reasons": [{"code": "dealbreaker", "dimension": "customer"}, {"code": "below-gate"}],
    "missingEvidence": ["gtm"],
}


def test_assessment_and_version_summary_agree_with_schema():
    from mye_kit.contracts import AssessInput, Assessment, VersionSummary
    from pydantic import ValidationError

    a = Assessment.model_validate(ASSESSMENT)
    assert a.dump() == ASSESSMENT
    assert _engine_def_errors("Assessment", a.dump()) == []
    vs = VersionSummary(version=4, author="persona:market", reason="score", overall=7.6111, verdict="no-go",
                        confidence="high", assessment=a, created_at="2026-12-22T10:00:00.000Z")
    assert schemas.def_errors("report", "VersionSummary", vs.dump()) == []
    assert AssessInput(report=sample_report()).dump()["report"]["ideaId"] == "shiftplate"
    assert _engine_def_errors("AssessInput", AssessInput(report=sample_report()).dump()) == []
    for bad in ({"model": 3}, {"lens": "seed"}, {"reasons": [{"code": "vibes"}]}, {"surprise": 1}):
        assert _engine_def_errors("Assessment", {**ASSESSMENT, **bad}), bad
        with pytest.raises(ValidationError):
            Assessment.model_validate({**ASSESSMENT, **bad})


def test_verdicts_confidence_and_ops_match_schema_enums():
    from typing import get_args

    from mye_kit.contracts import ConfidenceLevel, Lens, Verdict

    defs = schemas.load_schema("engine")["$defs"]
    assert list(get_args(Verdict)) == defs["Verdict"]["enum"]
    assert list(get_args(ConfidenceLevel)) == defs["ConfidenceLevel"]["enum"]
    assert list(get_args(Lens)) == defs["Lens"]["enum"]
    reason_enum = defs["Reason"]["properties"]["code"]["enum"]
    from mye_kit.contracts import ReasonCode

    assert list(get_args(ReasonCode)) == reason_enum

# ---------- profile clarification questions ----------
def _profile_errors(name: str, payload):
    return schemas.def_errors("profile", name, payload)


def test_profile_question_models_agree_with_schema():
    import pytest
    from mye_kit.contracts import (
        Fact,
        ProfileQuestion,
        ProfileQuestionAnswer,
        ProfileQuestionList,
        ProfileQuestionOption,
        ProfileQuestionResult,
    )
    from pydantic import ValidationError

    opts = [ProfileQuestionOption(value="keep_first", label="Six years of backend engineering in Python",
                                  description="Keep this one"),
            ProfileQuestionOption(value="keep_both", label="Keep both")]

    def mk(kind, **kw):
        base = dict(id="q_0a1b2c3d", kind=kind, text="Which describes your team experience?",
                    fact_ids=["team_lead", "team_four"], options=opts, allow_other=True, status="open",
                    created_at="2026-12-22T10:00:00.000Z", document_id="d_0a1b2c3d", why="Two facts overlap")
        return ProfileQuestion(**{**base, **kw})

    for kind in ("conflict", "duplicate", "ambiguous", "unclear-type", "missing-detail"):
        q = mk(kind)
        assert _profile_errors("ProfileQuestion", q.dump()) == []
        assert ProfileQuestion.model_validate(q.dump()) == q
    assert mk("conflict").dump()["factIds"] == ["team_lead", "team_four"]

    assert _profile_errors("ProfileQuestionAnswer", {}) != []
    assert _profile_errors("ProfileQuestionAnswer", {"selected": ["a", "b"]}) != []
    with pytest.raises(ValidationError):
        ProfileQuestionAnswer()
    with pytest.raises(ValidationError):
        ProfileQuestionAnswer(selected=["a", "b"])
    with pytest.raises(ValidationError):
        mk("conflict", fact_ids=[f"fact_{i}" for i in range(7)])
    too_many = mk("conflict").dump() | {"factIds": [f"fact_{i}" for i in range(7)]}
    assert _profile_errors("ProfileQuestion", too_many) != []

    plain = Fact(id="python_prod", text="Six years of backend engineering in Python", node_type="Skill",
                 tier="profile", confidence="high", status="pending", source="paste", level=3)
    flagged = plain.model_copy(update={"open_question_ids": ["q_0a1b2c3d"]})
    assert "openQuestionIds" not in plain.dump()
    for f in (plain, flagged):
        assert _profile_errors("Fact", f.dump()) == []
        assert Fact.model_validate(f.dump()) == f
    assert flagged.dump()["openQuestionIds"] == ["q_0a1b2c3d"]

    answered = mk("conflict", status="resolved", answer=ProfileQuestionAnswer(selected=["keep_first"]),
                  answered_at="2026-12-22T10:05:00.000Z", outcome="Kept the Python backend fact.")
    res = ProfileQuestionResult(question=answered, facts=[plain], removed=["team_four"])
    assert _profile_errors("ProfileQuestionResult", res.dump()) == []
    assert ProfileQuestionResult.model_validate(res.dump()) == res
    lst = ProfileQuestionList(questions=[mk("duplicate"), answered], open=1)
    assert _profile_errors("ProfileQuestionList", lst.dump()) == []


def _qa_errors(name: str, payload):
    return schemas.def_errors("qa", name, payload)


def test_rescore_models_agree_with_schema():
    from mye_kit.contracts import Rescore, RescoreAccepted, RescoreAnswer, RescoreRequest
    from pydantic import ValidationError

    ans = RescoreAnswer(question_id="q-1", question="Who pays first?", answer="A caterer, 3 sites.",
                        verdict="partial", finding_ids=["f-market-a-q-1-0"])
    rid = "rescore-0123456789ab"
    req = RescoreRequest(idea_id="shiftplate", run_id=rid, persona="market",
                         dimension_key="market", answers=[ans])
    assert _qa_errors("RescoreRequest", req.dump()) == []
    assert RescoreRequest.model_validate(req.dump()) == req
    assert req.dump()["answers"][0]["findingIds"] == ["f-market-a-q-1-0"]
    acc = RescoreAccepted(run_id="rescore-1")
    assert _qa_errors("RescoreAccepted", acc.dump()) == [] and acc.dump() == {"runId": "rescore-1"}

    minimal = Rescore(status="skipped", dimension_key="market", attempts=0)
    full = Rescore(status="done", dimension_key="market", run_id="rescore-1", attempts=3, from_version=2,
                   to_version=3, score_before=5.0, score_after=6.5, note="Score moved up")
    for r in (minimal, full):
        assert _qa_errors("Rescore", r.dump()) == []
        assert Rescore.model_validate(r.dump()) == r
    assert minimal.dump() == {"status": "skipped", "dimensionKey": "market", "attempts": 0}

    bad_model = [
        lambda: Rescore(status="done", dimension_key="market", attempts=4),
        lambda: Rescore(status="paused", dimension_key="market", attempts=0),
        lambda: Rescore(status="done", dimension_key="Market1", attempts=0),
        lambda: Rescore(status="done", dimension_key="market", attempts=0, from_version=0),
        lambda: Rescore(status="done", dimension_key="market", attempts=0, note="x" * 201),
        lambda: RescoreAnswer(question_id="q", question="q", answer="a", verdict="rejected", finding_ids=[]),
        lambda: RescoreAnswer(question_id="q", question="q" * 601, answer="a", verdict="partial",
                               finding_ids=[]),
        lambda: RescoreRequest(idea_id="shiftplate", run_id=rid, persona="market", dimension_key="market",
                               answers=[]),
        lambda: RescoreRequest(idea_id="shiftplate", run_id=rid, persona="market", dimension_key="market",
                               answers=[ans] * 6),
        lambda: RescoreRequest(idea_id="shiftplate", run_id=rid, persona="nobody", dimension_key="market",
                               answers=[ans]),
    ]
    for make in bad_model:
        with pytest.raises(ValidationError):
            make()
    base = req.dump()
    for bad in ({**base, "answers": []}, {**base, "answers": [base["answers"][0]] * 6},
                {**base, "persona": "nobody"}, {**base, "extra": 1},
                {k: v for k, v in base.items() if k != "runId"}):
        assert _qa_errors("RescoreRequest", bad) != []
    for run_id in ("run-1", "rescore-1", "rescore-0123456789AB", "rescore-0123456789abc"):
        bad = {**base, "runId": run_id}
        assert _qa_errors("RescoreRequest", bad) != []
        with pytest.raises(ValidationError):
            RescoreRequest.model_validate(bad)
    assert _qa_errors("RescoreAnswer", {**base["answers"][0], "verdict": "rejected"}) != []
    assert _qa_errors("Rescore", {"status": "done", "dimensionKey": "market", "attempts": 4}) != []


def test_rescore_reason_mirrors_agree_with_schema():
    from typing import get_args

    from mye_kit.contracts import (
        Rescore,
        RescoreFailReason,
        RescoreRefusalCode,
        RescoreSkipReason,
        RunErrorReason,
    )
    from pydantic import ValidationError

    qa = schemas.load_schema("qa")["$defs"]
    props = qa["Rescore"]["properties"]
    assert list(get_args(RescoreSkipReason)) == props["skipReason"]["enum"]
    assert list(get_args(RescoreFailReason)) == props["failReason"]["enum"]
    assert list(get_args(RescoreRefusalCode)) == qa["RescoreRefusalCode"]["enum"]
    run_error = next(b for b in schemas.load_schema("events")["oneOf"]
                     if b["properties"]["type"]["const"] == "run.error")
    assert list(get_args(RunErrorReason)) == run_error["properties"]["reason"]["enum"]

    r = Rescore(status="failed", dimension_key="market", attempts=1, fail_reason="rejected", note="stale")
    assert r.dump()["failReason"] == "rejected" and _qa_errors("Rescore", r.dump()) == []
    s = Rescore(status="skipped", dimension_key="market", attempts=0, skip_reason="manual-score")
    assert s.dump()["skipReason"] == "manual-score" and _qa_errors("Rescore", s.dump()) == []
    for bad in ({"fail_reason": "nope"}, {"skip_reason": "no-dimension"}):
        with pytest.raises(ValidationError):
            Rescore(status="failed", dimension_key="market", attempts=0, **bad)


def test_evidence_ids_and_assessment_bounds_agree_with_schema():
    from mye_kit.contracts import SetScore
    from pydantic import ValidationError

    ok = SetScore(dimension="market", score=6, rationale="Because.",
                  evidence_ids=["f-tech-hosting-cost", "f-intake-0"])
    op = ok.dump()
    assert schemas.def_errors("patch", "Op", op) == []
    # an evidence id is any finding id, and Finding.id is a plain string: no length or character rule
    for plain in (["x" * 80], ["has space"]):
        kept = SetScore(dimension="market", score=6, rationale="Because.", evidence_ids=plain)
        assert kept.dump()["evidenceIds"] == plain
        assert schemas.def_errors("patch", "Op", {**op, "evidenceIds": plain}) == []
    with pytest.raises(ValidationError):
        SetScore(dimension="market", score=6, rationale="Because.", evidence_ids=["f"] * 13)
    assert schemas.def_errors("patch", "Op", {**op, "evidenceIds": ["f"] * 13}) != []
    for key in ("dealbreakers", "reasons", "missingEvidence"):
        sub = schemas.load_schema("engine")["$defs"]["Assessment"]["properties"][key]
        assert sub["maxItems"] == 32


def test_chat_digest_has_no_field_nobody_produces():
    base = {"ideaRaw": "x", "stage": "validate", "report": {"version": 2, "overall": 6.1}}
    assert schemas.def_errors("chat", "ReportDigest", base) == []
    for extra in ({"verdict": "conditional"}, {"confidence": "medium"}):
        bad = {**base, "report": {**base["report"], **extra}}
        assert schemas.def_errors("chat", "ReportDigest", bad) != []
