# ruff: noqa: E501
from __future__ import annotations

from profile_helpers import GOOD, extraction, fact

RAW_NET, RAW_RESERVE = 8123, 4567


def seeded(make):
    reply = extraction(
        fact("a", "Python in production", level=3, nodeType="Skill"),
        fact("b", "Cloud infrastructure on AWS", level=3),
        fact("c", "Works best in short morning blocks", "Preference", "style"),
        fact("d", "Net monthly income", "Finance", "private", value=RAW_NET, metric="net_monthly"),
        fact("e", "Cash reserve", "Finance", "private", value=RAW_RESERVE, metric="reserve"),
        fact("f", "Founder", "Role"),
        edges=[{"s": "f", "rel": "HAS_SKILL", "t": "a"}, {"s": "f", "rel": "EARNS", "t": "d"}])
    svc, _router, client = make(reply)
    for f in client.post("/v1/profile/import", json={"text": GOOD}).json()["facts"]:
        client.post(f"/v1/profile/facts/{f['id']}/confirm")
    return svc, client


def test_agent_context_tiers(make):
    svc, client = seeded(make)
    ctx = client.get("/v1/profile/agent-context").json()
    labels = {n["label"] for n in ctx["nodes"]}
    assert labels == {"Python in production", "Cloud infrastructure on AWS", "Founder"}  # profile, verbatim
    assert all(n["tier"] == "profile" for n in ctx["nodes"])
    by_label = {n["label"]: n["id"] for n in ctx["nodes"]}
    assert ctx["edges"] == [{"s": by_label["Founder"], "rel": "HAS_SKILL", "t": by_label["Python in production"]}]
    raw = client.get("/v1/profile/agent-context").text
    for leaked in (str(RAW_NET), str(RAW_RESERVE), "Net monthly income", "Cash reserve", "morning blocks"):
        assert leaked not in raw
    # derived by the finance engine: 8123 net, 70% assumed expenses -> surplus, half to venture
    assert isinstance(ctx["financeDerived"]["ventureCashPerMonthPln"], int)
    assert ctx["financeDerived"]["ventureCashPerMonthPln"] == svc.engine_call(
        "finance.plan", {"netMonthlyPln": RAW_NET, "startupBudgetPln": 0, "reservePln": RAW_RESERVE,
                         "items": []})["toVenturePln"]


def test_full_graph_keeps_private_and_style_but_agent_graph_does_not(make):
    svc, client = seeded(make)
    assert {n["tier"] for n in client.get("/v1/profile/graph").json()["nodes"]} == {"profile", "private", "style"}
    g = svc.agent_graph()
    assert {n["tier"] for n in g["nodes"]} == {"profile"}
    assert all(e["s"] in {n["id"] for n in g["nodes"]} and e["t"] in {n["id"] for n in g["nodes"]}
               for e in g["edges"])


def test_agent_context_without_engine_still_filters(make):
    svc, client = seeded(make)
    svc._engine = None
    ctx = client.get("/v1/profile/agent-context").json()
    assert ctx["financeDerived"] == {} and len(ctx["nodes"]) == 3


def test_coverage_uses_engine_and_needs_known_idea(make):
    _svc, client = seeded(make)
    r = client.get("/v1/profile/coverage?ideaId=shiftplate")
    assert r.status_code == 200
    body = r.json()
    assert len(body["rows"]) >= 14 and isinstance(body["founderFit"], (int, float))
    assert "planningStyle" in body["agentContext"] and body["agentContext"]["planningStyle"] == []
    unknown = client.get("/v1/profile/coverage?ideaId=nope")  # unknown ideas get the default requirements
    assert unknown.status_code == 200 and {r["capability"] for r in unknown.json()["rows"]} >= {"product_eng", "pm"}
    assert "domain_food" not in {r["capability"] for r in unknown.json()["rows"]}
    assert client.get("/v1/profile/coverage").status_code == 422
    assert client.get("/v1/profile/coverage?ideaId=shiftplate&market=ZZZ").status_code == 422
    ctx = client.get("/v1/profile/agent-context?ideaId=shiftplate").json()
    assert ctx["coverage"]["graphVersion"] >= 2 and ctx["coverage"]["planningStyle"] == []
    assert "morning blocks" not in str(ctx)


def test_tagged_facts_count_toward_coverage(make):
    reply = extraction(
        fact("a", "Closed enterprise contracts", "Role", capabilities=["b2b_sales", "legal", "bogus"]),
        fact("b", "Negotiation private note", "Preference", "style", capabilities=["b2b_sales"]))
    svc, router, client = make(reply)
    for f in client.post("/v1/profile/import", json={"text": GOOD}).json()["facts"]:
        client.post(f"/v1/profile/facts/{f['id']}/confirm")
    assert "b2b_sales: " in router.prompts() and "legal: " in router.prompts()  # ids come from graph.capabilities
    tagged = [n for n in svc.store.graph()["nodes"] if n.get("props", {}).get("capabilities")]
    assert {tuple(n["props"]["capabilities"]) for n in tagged} == {("b2b_sales", "legal")}  # bogus dropped; style-tier tags are stripped
    rows = {r["capability"]: r for r in client.get("/v1/profile/coverage?ideaId=whatever").json()["rows"]}
    assert rows["b2b_sales"]["have"] == 3.0 and rows["b2b_sales"]["via"] == [next(n["id"] for n in tagged if n["label"] == "Closed enterprise contracts")]
    assert rows["legal"]["have"] == 3.0
