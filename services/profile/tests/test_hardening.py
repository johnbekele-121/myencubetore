# ruff: noqa: E501, RUF001, RUF059, S103
"""Security-review regressions: filter parity and bypasses, server-side tiers, ReDoS, NaN, merge, deletion."""

from __future__ import annotations

import logging
import time

import pytest
from mye_kit.engine import default_engine
from mye_profile.sensitivity import filter_text
from profile_helpers import GOOD, extraction, fact

ENGINE = default_engine().call

# Sentences the engine alone misses (or only the Python set knows): all must go on the engine path too.
PARITY = [
    "I am married with two kids.", "My son is five.", "I have a disability.", "I had surgery last year.",
    "I am a Sikh.", "I am pregnant.", "I am 6 foot tall.", "I have cancer.", "Living with diabetes.",
    "I have HIV.", "I am bipolar.", "I am autistic.", "She has epilepsy.", "A chronic condition.",
    "In remission now.", "I have an anxiety disorder.", "I am gay.", "I am a lesbian.", "Active in LGBT groups.",
    "I am transgender.", "My sexual orientation is private.", "I am vegan.", "Only halal food.", "Strictly kosher.",
    "I am Polish.", "I'm German.", "I'm a citizen of Brazil.", "I'm 34.", "Aged 34 now.", "I am 34 years old.",
    "Been around 34 years.",
]
BYPASS = [
    "I have a disa​bility.",                       # zero-width space
    "I have a disa­bility.",                       # soft hyphen
    "I am prеgnant.",                                  # Cyrillic e
    "I am ρregnant.",                             # Greek rho
    "My ｆａｍｉｌｙ is large.",                         # fullwidth
    "I have a disa-\nbility.",                         # hyphenated break
    "I have a disa-  \n  bility.",
    "I am married\nwith two kids.",                    # wrapped
    "MY SON IS FIVE.",
    "Reach me at zq​mail@mail.example.",
]
SURVIVE = ["Led a team from 2019-2023 on payments.", "I have 15 years of experience in logistics.",
           "I speak Polish with customers.", "Built a hospital scheduling product.", "Managed 40 engineers."]


@pytest.mark.parametrize("engine", [ENGINE, None], ids=["engine", "python"])
@pytest.mark.parametrize("s", PARITY + BYPASS)
def test_dropped_on_both_paths(s, engine):
    r = filter_text("I build APIs. " + s + " I run infrastructure.", engine)
    assert r.kept == ["I build APIs.", "I run infrastructure."]
    assert sum(r.dropped.values()) >= 1


@pytest.mark.parametrize("engine", [ENGINE, None], ids=["engine", "python"])
def test_professional_text_survives(engine):
    r = filter_text("\n".join(SURVIVE), engine)
    assert r.kept == SURVIVE and r.dropped == {}


def test_engine_and_python_paths_agree_on_one_corpus():
    corpus = "\n".join(PARITY + SURVIVE + ["Notes about church zqfaith.", "I code in Rust."])
    a, b = filter_text(corpus, ENGINE), filter_text(corpus, None)
    assert a.kept == b.kept and a.dropped == b.dropped


def test_engine_failure_is_logged_by_class_only(caplog):
    class Boom(Exception):
        pass

    def bad(op, inp):
        raise Boom("secret zqlogleak")
    caplog.set_level(logging.DEBUG)
    r = filter_text("I code. I have cancer zqlogleak.", bad)
    assert r.kept == ["I code."]
    assert "Boom" in caplog.text and "zqlogleak" not in caplog.text


def test_engine_only_drop_is_still_dropped():
    # engine reports a sentence as dropped that the Python rules keep: it must go
    def eng(op, inp):
        return {"kept": ["I code."], "excluded": {"x": 1}}
    r = filter_text("I code.\nWeird thing zqeng.", eng)
    assert r.kept == ["I code."] and r.dropped == {"other": 1}


@pytest.mark.parametrize("text", ["a" * 50_000, ("a" * 60 + "@") * 800, "+1" + "1 " * 20_000, "a@" * 25_000])
def test_pathological_input_is_fast(text):
    t0 = time.perf_counter()
    r = filter_text(text, ENGINE)
    assert time.perf_counter() - t0 < 1.0
    assert (r.kept == [] and r.dropped.get("oversize", 0) >= 1) or r.dropped


def test_oversize_sentence_counted():
    r = filter_text("ok one. " + "x" * 1500 + ".\nok two.", ENGINE)
    assert r.dropped == {"oversize": 1} and r.kept == ["ok one.", "ok two."]


# ---------- server-side tier ----------
def import_confirm(make, *facts, edges=None):
    svc, router, client = make(extraction(*facts, edges=edges))
    body = client.post("/v1/profile/import", json={"text": GOOD}).json()
    for f in body["facts"]:
        client.post(f"/v1/profile/facts/{f['id']}/confirm")
    return svc, client, body


def test_model_cannot_choose_tier(make):
    svc, client, body = import_confirm(
        make,
        fact("a", "Net monthly income", "Finance", "profile", value=8123, metric="net_monthly"),
        fact("b", "Short morning blocks", "Preference", "profile"),
        fact("c", "Python", "Skill", "private", value=5, metric="reserve", blocking=True, level=2))
    tiers = {f["text"]: f["tier"] for f in body["facts"]}
    assert tiers == {"Net monthly income": "private", "Short morning blocks": "style", "Python": "profile"}
    skill = next(n for n in client.get("/v1/profile/graph").json()["nodes"] if n["label"] == "Python")
    assert "props" not in skill and skill["level"] == 2  # value/metric/blocking only live on their own types
    ctx = client.get("/v1/profile/agent-context").text
    assert "Net monthly income" not in ctx and "8123" not in ctx and "morning" not in ctx
    assert "Net monthly income" not in str(svc.agent_graph())


def test_amounts_in_profile_facts_are_rejected(make):
    _, _, body = import_confirm(
        make, fact("a", "Earns 12000 per year as a consultant", "Role"), fact("b", "Charges $90 an hour", "Skill"),
        fact("c", "Salary expectations matter", "Goal"), fact("d", "Worked at Acme 2019-2022", "Org"))
    assert [f["text"] for f in body["facts"]] == ["Worked at Acme 2019-2022"] and body["invalid"] == 3


def test_agent_views_strip_props_to_whitelist(make):
    svc, client, _ = import_confirm(
        make, fact("a", "Founder", "Role", capabilities=["b2b_sales"]), fact("b", "Hard deadline", "Constraint", blocking=True))
    for n in svc.agent_graph()["nodes"]:
        assert set(n.get("props", {})) <= {"capabilities", "blocking"}
    stored = svc.store.graph(("profile",))["nodes"]
    assert any(n.get("props") for n in stored)


def test_ids_are_opaque(make):
    svc, client, body = import_confirm(make, fact("a", "Python in production", "Skill"))
    fid = body["facts"][0]["id"]
    assert fid.startswith("s_") and "python" not in fid and len(fid) == 10


def test_person_and_place_not_extractable_and_rels_whitelisted(make):
    _, _, body = import_confirm(
        make, fact("a", "Some person", "Person"), fact("b", "Some city", "Place"), fact("c", "Python"), fact("d", "Rust"),
        edges=[{"s": "c", "rel": "KNOWS_PERSONALLY", "t": "d"}, {"s": "c", "rel": "BUILT", "t": "d"}])
    assert [f["text"] for f in body["facts"]] == ["Python", "Rust"] and body["invalid"] == 3


# ---------- numbers ----------
def test_nan_and_infinity_rejected(make):
    raw = ('{"facts":[{"ref":"a","text":"Net income","nodeType":"Finance","value":NaN,"metric":"net_monthly"},'
           '{"ref":"b","text":"Reserve","nodeType":"Finance","value":Infinity,"metric":"reserve"},'
           '{"ref":"c","text":"Python","nodeType":"Skill","level":NaN},'
           '{"ref":"d","text":"Rust","nodeType":"Skill","level":2}],"edges":[]}')
    _, router, client = make(raw)
    body = client.post("/v1/profile/import", json={"text": GOOD}).json()
    assert [f["text"] for f in body["facts"]] == ["Rust"] and body["invalid"] == 3


def test_poisoned_db_value_does_not_break_agent_context(make):
    svc, client, _ = import_confirm(make, fact("a", "Net", "Finance", value=1000, metric="net_monthly"))
    svc.store._c.execute("UPDATE nodes SET props='{\"value\": 1e999, \"metric\": \"net_monthly\"}'")
    out = svc.agent_context()
    assert out["financeDerived"] == {}
    assert client.get("/v1/profile/agent-context").status_code == 200


# ---------- merge ----------
def test_merge_refuses_mixed_types_and_amounts_and_keeps_wording_out_of_ids(make):
    svc, client, body = import_confirm(make, fact("a", "FastAPI"), fact("b", "Quartz zqold wording"), fact("c", "Led team", "Role"),
                                       fact("d", "Net a", "Finance", value=1, metric="net_monthly"),
                                       fact("e", "Net b", "Finance", value=2, metric="reserve"))
    ids = {f["text"]: f["id"] for f in body["facts"]}
    post = lambda i, t: client.post("/v1/profile/facts/merge", json={"ids": i, "text": t})  # noqa: E731
    assert post([ids["FastAPI"], ids["Led team"]], "mixed").status_code == 422
    assert post([ids["FastAPI"], ids["Net a"]], "mixed again").status_code == 422
    assert post([ids["FastAPI"], ids["Quartz zqold wording"]], "Salary of 90000 PLN").status_code == 422
    assert post([ids["Net a"], ids["Net b"]], "Net 5000 PLN combined").status_code == 200  # private tier may hold amounts
    r = post([ids["FastAPI"], ids["Quartz zqold wording"]], "Python web APIs")
    assert r.status_code == 200 and "zqold" not in r.json()["id"]


# ---------- deletion ----------
def test_removed_and_replaced_text_not_in_db_or_wal(make, tmp_path):
    svc, client, body = import_confirm(make, fact("a", "Gone zqremoved wording"), fact("b", "Old zqmerged one"),
                                       fact("c", "Old zqmerged two"))
    ids = {f["text"]: f["id"] for f in body["facts"]}
    assert client.delete(f"/v1/profile/facts/{ids['Gone zqremoved wording']}").status_code == 200
    r = client.post("/v1/profile/facts/merge", json={"ids": [ids["Old zqmerged one"], ids["Old zqmerged two"]], "text": "Merged fresh text"})
    assert r.status_code == 200
    for f in tmp_path.glob("profile.db*"):
        data = f.read_bytes()
        assert b"zqremoved" not in data and b"zqmerged" not in data, f.name
    wal = tmp_path / "profile.db-wal"
    assert not wal.exists() or wal.stat().st_size == 0


# ---------- caps and perms ----------
def test_pending_cap_returns_409(make):
    svc, router, client = make(extraction(fact("a", "Python")))
    from mye_profile import service
    service.MAX_PENDING = 1
    try:
        assert client.post("/v1/profile/import", json={"text": GOOD}).status_code == 200
        n = len(router.requests)
        assert client.post("/v1/profile/import", json={"text": GOOD}).status_code == 409
        assert len(router.requests) == n
    finally:
        service.MAX_PENDING = 200


def test_router_usage_key_is_forgotten(make):
    svc, router, client = make(extraction(fact("a", "Python")))
    forgotten = []
    router.forget = forgotten.append
    client.post("/v1/profile/import", json={"text": GOOD})
    assert forgotten == ["profile-import"]


def test_existing_parent_dir_is_not_chmodded(tmp_path):
    import os

    from mye_profile.store import ProfileStore
    d = tmp_path / "shared"
    d.mkdir()
    # A shared, pre-existing directory with group/other read: the store must leave its mode alone.
    os.chmod(d, 0o755)  # nosemgrep: python.lang.security.audit.insecure-file-permissions.insecure-file-permissions
    ProfileStore(d / "profile.db").close()
    assert (d.stat().st_mode & 0o777) == 0o755
    assert ((d / "profile.db").stat().st_mode & 0o777) == 0o600
