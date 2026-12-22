"""Real profile app responses validate against packages/contracts/schemas/profile.schema.json."""
# ruff: noqa: E501
from __future__ import annotations

import pytest
from mye_kit.schemas import def_errors
from profile_helpers import GOOD, extraction, fact

REPLY = extraction(
    fact("a", "Python in production", level=3),
    fact("b", "Cloud infrastructure on AWS", level=2, capabilities=["b2b_sales"]),
    fact("c", "Works best in short morning blocks", "Preference", "style"),
    fact("d", "Net monthly income", "Finance", "private", value=8123, metric="net_monthly"),
    fact("e", "Cannot relocate", "Constraint", blocking=True),
    fact("f", "Founder", "Role"),
    edges=[{"s": "f", "rel": "HAS_SKILL", "t": "a"}])


def ok(definition: str, payload) -> None:
    assert def_errors("profile", definition, payload) == [], payload


@pytest.fixture
def seeded(make):
    _svc, _router, client = make(REPLY)
    res = client.post("/v1/profile/import", json={"text": GOOD, "source": "paste"})
    return client, res


def test_import_result_and_facts(seeded):
    client, res = seeded
    body = res.json()
    assert body["facts"]
    ok("ImportResult", body)
    for f in body["facts"]:
        ok("Fact", f)
    ok("FactList", client.get("/v1/profile/facts").json())
    ok("FactList", client.get("/v1/profile/facts?status=pending").json())


def test_dropped_counts_are_validated(make):
    _svc, _r, client = make(REPLY)
    body = client.post("/v1/profile/import", json={"text": "Notes about medication zqhealth. " + GOOD}).json()
    assert body["dropped"]
    ok("ImportResult", body)


def test_import_with_no_kept_sentences(make):
    _svc, _r, client = make(REPLY)
    ok("ImportResult", client.post("/v1/profile/import", json={"text": "My home address is zqaddress."}).json())
    ok("FactList", client.get("/v1/profile/facts").json())


def test_confirm_merge_remove_graph(seeded):
    client, res = seeded
    facts = res.json()["facts"]
    skills = [f["id"] for f in facts if f["nodeType"] == "Skill"]
    for f in facts:
        c = client.post(f"/v1/profile/facts/{f['id']}/confirm")
        ok("Fact", c.json())
    ok("ProfileGraph", client.get("/v1/profile/graph").json())
    merged = client.post("/v1/profile/facts/merge", json={"ids": skills, "text": "Backend and cloud engineering"})
    ok("Fact", merged.json())
    ok("MergeRequest", {"ids": skills, "text": "Backend and cloud engineering"})
    ok("OkResponse", client.delete(f"/v1/profile/facts/{merged.json()['id']}").json())


def test_coverage_and_agent_context(seeded):
    client, res = seeded
    for f in res.json()["facts"]:
        client.post(f"/v1/profile/facts/{f['id']}/confirm")
    cov = client.get("/v1/profile/coverage?ideaId=shiftplate")
    assert cov.status_code == 200, cov.text
    ok("CoverageResult", cov.json())
    ok("AgentContext", client.get("/v1/profile/agent-context").json())
    ok("AgentContext", client.get("/v1/profile/agent-context?ideaId=shiftplate").json())


def test_empty_state(make):
    _svc, _r, client = make(REPLY)
    ok("ProfileGraph", client.get("/v1/profile/graph").json())
    ok("AgentContext", client.get("/v1/profile/agent-context").json())


def test_errors_match_error_shape(make):
    _svc, _r, client = make(REPLY)
    for r in (client.get("/v1/profile/facts?status=x"), client.post("/v1/profile/facts/nope/confirm"),
              client.get("/v1/profile/coverage"), client.get("/v1/profile/coverage?ideaId=shiftplate&market=XX"),
              client.post("/v1/profile/import", json={"text": ""}), client.post("/v1/profile/facts/merge", json={})):
        assert r.status_code >= 400
        ok("Error", r.json())


def test_requests_and_rejections():
    ok("ImportRequest", {"text": "hello", "source": "paste"})
    assert def_errors("profile", "ImportRequest", {"text": ""})
    assert def_errors("profile", "ImportRequest", {"text": "x", "nationality": "y"})
    assert def_errors("profile", "Fact", {"id": "a1", "text": "hi", "nodeType": "Person", "tier": "profile",
                                         "confidence": "high", "status": "pending", "source": "paste"})
