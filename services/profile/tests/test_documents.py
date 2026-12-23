"""Documents: save-then-process import, dedupe, retry, delete, resume, error mapping, privacy."""
# ruff: noqa: E501
from __future__ import annotations

import logging
import sqlite3

import pytest
from mye_kit.schemas import def_errors
from mye_profile import service as service_mod
from mye_profile.models import ImportRequest
from mye_profile.service import ProfileService
from mye_profile.store import MIGRATIONS, ProfileStore, StaleClaim
from profile_helpers import GOOD, SENSITIVE, GateRouter, extraction, fact

ONE = extraction(fact("a", "Python in production", level=3))
URL = "/v1/profile/documents"


def post(client, text=GOOD, source="paste"):
    return client.post("/v1/profile/import", json={"text": text, "source": source})


def ok(definition, payload):
    assert def_errors("profile", definition, payload) == [], payload


def test_accepted_then_done_with_facts(make):
    _svc, router, client = make(ONE)
    r = post(client)
    assert r.status_code == 202
    doc = r.json()["document"]
    assert r.json()["reused"] is False and doc["status"] == "queued" and doc["attempts"] == 0 and doc["facts"] == 0
    client.drain()
    done = client.get(f"{URL}/{doc['id']}").json()
    assert done["status"] == "done" and done["facts"] == 1 and done["attempts"] == 1 and "error" not in done
    assert done["text"].startswith("I build FastAPI") and done["chars"] == len(done["text"]) and done["kept"] == 4
    assert len(client.get("/v1/profile/facts?status=pending").json()["facts"]) == 1
    assert client.get("/v1/profile/facts").json()["imports"][0]["facts"] == 1  # import_log still written
    assert client.get("/v1/profile/facts").json()["facts"][0]["source"].startswith("import:paste:")
    assert len(router.requests) == 1


def test_list_after_refresh_is_newest_first_without_text(make):
    _svc, _r, client = make(ONE)
    first = post(client, GOOD).json()["document"]["id"]
    client.drain()
    second = post(client, "I know logistics software well.").json()["document"]["id"]
    client.drain()
    docs = client.get(URL).json()["documents"]  # what a refreshed page sees
    assert [d["id"] for d in docs] == [second, first]
    assert all("text" not in d and d["status"] == "done" for d in docs)
    ok("DocumentList", {"documents": docs})


def test_dedupe_returns_reused_without_second_extraction(make):
    _svc, router, client = make(ONE)
    first = post(client).json()
    client.drain()
    n = len(router.requests)
    again = post(client, GOOD + "\n" + SENSITIVE["health"])  # same kept text, dropped sentence differs
    assert again.status_code == 200 and again.json()["reused"] is True
    assert again.json()["document"]["id"] == first["document"]["id"]
    client.drain()
    assert len(router.requests) == n and len(client.get(URL).json()["documents"]) == 1


def test_dedupe_while_processing(make):
    gate = GateRouter(ONE)
    _svc, router, client = make(router=gate)
    first = post(client).json()["document"]["id"]
    client.portal.call(gate.entered.wait)
    assert client.get(f"{URL}/{first}").json()["status"] == "processing"
    dup = post(client)
    assert dup.status_code == 200 and dup.json()["reused"] is True and dup.json()["document"]["status"] == "processing"
    client.portal.call(gate.release.set)
    client.drain()
    assert len(router.requests) == 1


def test_failed_then_retry_then_done(make):
    _svc, _router, client = make("nope", "nope", ONE)
    doc = post(client).json()["document"]
    client.drain()
    failed = client.get(f"{URL}/{doc['id']}").json()
    assert failed["status"] == "failed" and failed["error"]["code"] == "extraction_failed" and failed["attempts"] == 1
    ok("ProfileDocumentDetail", failed)
    r = client.post(f"{URL}/{doc['id']}/retry")
    assert r.status_code == 202 and r.json()["reused"] is False and r.json()["document"]["status"] == "queued"
    assert "error" not in r.json()["document"]
    client.drain()
    done = client.get(f"{URL}/{doc['id']}").json()
    assert done["status"] == "done" and done["facts"] == 1 and done["attempts"] == 2
    assert client.post(f"{URL}/{doc['id']}/retry").status_code == 409
    assert client.post(f"{URL}/{doc['id']}/retry").json()["error"]["code"] == "not_retryable"


def test_reimport_of_failed_document_requeues_it(make):
    _svc, _r, client = make("nope", "nope", ONE)
    doc = post(client).json()["document"]
    client.drain()
    again = post(client)
    assert again.status_code == 202 and again.json()["reused"] is False and again.json()["document"]["id"] == doc["id"]
    assert again.json()["document"]["status"] == "queued"
    client.drain()
    assert client.get(f"{URL}/{doc['id']}").json()["status"] == "done"
    assert len(client.get(URL).json()["documents"]) == 1


def test_delete_rules(make):
    gate = GateRouter(ONE)
    _svc, _r, client = make(router=gate)
    did = post(client).json()["document"]["id"]
    client.portal.call(gate.entered.wait)
    busy = client.delete(f"{URL}/{did}")
    assert busy.status_code == 409 and busy.json()["error"]["code"] == "document_busy"
    client.portal.call(gate.release.set)
    client.drain()
    r = client.delete(f"{URL}/{did}")
    assert r.status_code == 200 and r.json() == {"ok": True}
    assert client.get(f"{URL}/{did}").status_code == 404 and client.delete(f"{URL}/{did}").status_code == 404
    assert len(client.get("/v1/profile/facts").json()["facts"]) == 1  # extracted facts stay
    assert client.get(URL).json() == {"documents": []}


def test_queued_document_cannot_be_deleted(make):
    gate = GateRouter(ONE)
    _svc, _r, client = make(router=gate)
    post(client)
    client.portal.call(gate.entered.wait)
    queued = post(client, "A second distinct note about my skills.").json()["document"]
    assert queued["status"] == "queued"
    assert client.delete(f"{URL}/{queued['id']}").status_code == 409
    client.portal.call(gate.release.set)
    client.drain()
    assert [d["status"] for d in client.get(URL).json()["documents"]] == ["done", "done"]


def test_nothing_kept_is_done_without_model_call(make):
    _svc, router, client = make(ONE)
    r = post(client, "\n".join(SENSITIVE.values()))
    assert r.status_code == 202
    doc = r.json()["document"]
    assert doc["status"] == "done" and doc["facts"] == 0 and doc["kept"] == 0 and doc["chars"] == 0
    assert sum(doc["dropped"].values()) == len(SENSITIVE) and doc["attempts"] == 0
    ok("ImportAccepted", r.json())
    assert client.get(f"{URL}/{doc['id']}").json()["text"] == "" and router.requests == []


class Boom:
    def __init__(self, exc: Exception) -> None:
        self.exc = exc

    async def complete(self, *a, **k):
        raise self.exc


class NoProviderAvailable(RuntimeError):
    pass


class AuthError(RuntimeError):
    pass


class BudgetExceeded(RuntimeError):
    pass


@pytest.mark.parametrize("exc,code", [
    (NoProviderAvailable("zqmodel"), "no_provider"), (AuthError("zqmodel"), "no_provider"),
    (BudgetExceeded("zqmodel"), "budget_exceeded"), (RuntimeError("zqmodel output zqsecret"), "internal"),
    (KeyError("zqmodel"), "internal")])
def test_error_code_mapping(make, exc, code, caplog):
    caplog.set_level(logging.DEBUG)
    _svc, _r, client = make(router=Boom(exc))
    doc = post(client).json()["document"]
    client.drain()
    got = client.get(f"{URL}/{doc['id']}").json()
    assert got["status"] == "failed" and got["error"]["code"] == code
    ok("ProfileDocumentDetail", got)
    assert "zqmodel" not in got["error"]["message"] and "FastAPI" not in got["error"]["message"]
    assert "zqmodel" not in caplog.text and "FastAPI" not in caplog.text and "zqsecret" not in caplog.text
    assert doc["id"] in caplog.text and code in caplog.text


def test_too_many_pending_at_import_and_in_worker(make, monkeypatch):
    monkeypatch.setattr(service_mod, "MAX_PENDING", 1)
    gate = GateRouter(ONE)
    _svc, _r, client = make(router=gate)
    a = post(client, GOOD).json()["document"]["id"]
    client.portal.call(gate.entered.wait)
    b = post(client, "A second distinct note about my skills.").json()["document"]["id"]  # accepted: no facts yet
    client.portal.call(gate.release.set)
    client.drain()
    assert client.get(f"{URL}/{a}").json()["status"] == "done"
    second = client.get(f"{URL}/{b}").json()
    assert second["status"] == "failed" and second["error"]["code"] == "too_many_pending"
    r = post(client, "A third distinct note about my skills.")
    assert r.status_code == 409 and r.json()["error"]["code"] == "too_many_pending"


def test_queue_is_bounded(make, monkeypatch):
    monkeypatch.setattr(service_mod, "MAX_ACTIVE_DOCUMENTS", 2)
    gate = GateRouter(ONE)
    _svc, _r, client = make(router=gate)
    assert post(client, "First note about my skills.").status_code == 202
    assert post(client, "Second note about my skills.").status_code == 202
    r = post(client, "Third note about my skills.")
    assert r.status_code == 409 and r.json()["error"]["code"] == "too_many_documents"
    ok("Error", r.json())
    assert post(client, "Second note about my skills.").status_code == 200  # reuse is not blocked
    client.portal.call(gate.release.set)
    client.drain()
    assert post(client, "Third note about my skills.").status_code == 202


def test_resume_after_restart(make, tmp_path):
    svc1, _r, _c = make(ONE)
    text = "I build FastAPI services on AWS."
    outcome, doc = svc1.store.add_document(source="paste", text=text, sha256="0" * 64, kept=1, dropped={}, max_active=20)
    assert outcome == "created"
    assert svc1.store.claim_document()["id"] == doc["id"]  # crashed mid-processing
    assert svc1.store.document(doc["id"])["status"] == "processing"
    svc2, router2, client2 = make(ONE, name="profile.db")  # restart: new service on the same file
    client2.portal.call(svc2.start)
    client2.drain()
    got = client2.get(f"{URL}/{doc['id']}").json()
    assert got["status"] == "done" and got["facts"] == 1 and got["attempts"] == 2
    assert len(router2.requests) == 1


def test_stop_leaves_interrupted_document_queued(make):
    gate = GateRouter(ONE)
    svc, _r, client = make(router=gate)
    did = post(client).json()["document"]["id"]
    client.portal.call(gate.entered.wait)
    client.portal.call(svc.stop)
    assert client.get(f"{URL}/{did}").json()["status"] == "queued"
    assert client.get("/v1/profile/facts").json()["facts"] == []
    client.portal.call(gate.release.set)
    client.portal.call(svc.start)
    client.drain()
    assert client.get(f"{URL}/{did}").json()["status"] == "done"


def test_worker_runs_one_document_at_a_time(make):
    gate = GateRouter(ONE)
    _svc, _r, client = make(router=gate)
    post(client, "First note about my skills.")
    post(client, "Second note about my skills.")
    client.portal.call(gate.entered.wait)
    statuses = sorted(d["status"] for d in client.get(URL).json()["documents"])
    assert statuses == ["processing", "queued"]
    client.portal.call(gate.release.set)
    client.drain()


@pytest.mark.parametrize("bad", ["nope", "D_12345678", "d_xyz", "d_1234567", "d_" + "a" * 33, "d_ABCDEF12"])
def test_bad_ids_are_404(make, bad):
    _svc, _r, client = make(ONE)
    assert client.get(f"{URL}/{bad}").status_code == 404
    assert client.delete(f"{URL}/{bad}").status_code == 404
    assert client.post(f"{URL}/{bad}/retry").status_code == 404
    assert client.get(f"{URL}/d_00000000").json()["error"]["code"] == "not_found"


def test_dropped_text_never_in_documents_or_responses(make, caplog):
    svc, router, client = make(ONE)
    caplog.set_level(logging.DEBUG)
    text = GOOD + "\n" + "\n".join(SENSITIVE.values())
    r = post(client, text)
    client.drain()
    did = r.json()["document"]["id"]
    blobs = [r.text, client.get(URL).text, client.get(f"{URL}/{did}").text, caplog.text, router.prompts()]
    con = sqlite3.connect(svc.store.path)
    blobs.append(repr(con.execute("select * from documents").fetchall()))
    blobs.append("\n".join(svc.store._c.iterdump()))
    for blob in blobs:
        for s in SENSITIVE.values():
            assert s.rstrip(".") not in blob
        assert "zq" not in blob
    doc = client.get(f"{URL}/{did}").json()
    assert doc["dropped"] == {c: 1 for c in sorted(SENSITIVE)} and doc["text"].count("\n") == 3


def test_delete_scrubs_document_text_from_disk(make, tmp_path):
    _svc, _r, client = make(ONE)
    did = post(client, GOOD + " Unique zqscrub phrase here.").json()["document"]["id"]
    client.drain()
    client.delete(f"{URL}/{did}")
    for f in tmp_path.glob("profile.db*"):
        assert b"zqscrub" not in f.read_bytes(), f.name


def test_existing_database_upgrades_in_place(tmp_path):
    path = tmp_path / "old.db"
    con = sqlite3.connect(path)
    con.execute("CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY)")
    for sql in MIGRATIONS[0]:
        con.execute(sql)
    con.execute("INSERT INTO schema_migrations (id) VALUES (1)")
    con.execute("INSERT INTO facts VALUES ('s_aaaaaaaa','u','Python','Skill','profile','high','pending','import:paste:2026-01-01',NULL,'{}','2026-01-01')")
    con.commit()
    con.close()
    store = ProfileStore(path)
    assert [f["text"] for f in store.facts()] == ["Python"] and store.documents() == []
    assert {r[1] for r in store._c.execute("PRAGMA index_list(documents)")} >= {"documents_user_sha", "documents_user_created"}
    assert store._c.execute("PRAGMA secure_delete").fetchone()[0] == 1
    assert (path.stat().st_mode & 0o777) == 0o600


def test_service_without_router_finishes_document(tmp_path):
    import asyncio

    async def go():
        svc = ProfileService(store=ProfileStore(tmp_path / "p.db"))
        _o, doc = await svc.submit(ImportRequest(text=GOOD))
        await svc.drain()
        return svc.store.document(doc["id"])
    assert asyncio.run(go())["status"] == "done"


def flaky(obj, name, times=1):
    """Make obj.name raise sqlite3.OperationalError `times` times, then behave normally."""
    real, left = getattr(obj, name), [times]

    def wrapper(*a, **k):
        if left[0] > 0:
            left[0] -= 1
            raise sqlite3.OperationalError("database is locked")
        return real(*a, **k)
    setattr(obj, name, wrapper)


def test_worker_survives_add_extraction_error(make, caplog):
    svc, _r, client = make(ONE)
    flaky(svc.store, "add_extraction")
    a = post(client, "First note about my skills.").json()["document"]["id"]
    b = post(client, "Second note about my skills.").json()["document"]["id"]
    client.drain()
    first, second = (client.get(f"{URL}/{i}").json() for i in (a, b))
    assert first["status"] == "failed" and first["error"]["code"] == "internal"
    assert second["status"] == "done" and second["facts"] == 1
    assert len(client.get("/v1/profile/facts").json()["facts"]) == 1
    assert "database is locked" not in caplog.text


def test_worker_survives_finish_error(make):
    svc, _r, client = make(router=Boom(RuntimeError("x")))
    flaky(svc.store, "finish_document")  # the failure handler's own write fails once
    a = post(client, "First note about my skills.").json()["document"]["id"]
    b = post(client, "Second note about my skills.").json()["document"]["id"]
    client.drain()
    first, second = (client.get(f"{URL}/{i}").json() for i in (a, b))
    assert first["status"] == "failed" and first["error"]["code"] == "internal"  # marked by the worker's fallback
    assert second["status"] == "failed"
    assert not svc._task or svc._task.done()


def test_stale_claim_cannot_duplicate_facts(make):
    from mye_profile.models import ExtractedFact
    svc, _r, _c = make(ONE)
    _o, doc = svc.store.add_document(source="paste", text="I build APIs.", sha256="1" * 64, kept=1, dropped={},
                                     max_active=20)
    old = svc.store.claim_document()  # attempt 1, interrupted after extraction
    svc.store.resume_documents()
    new = svc.store.claim_document()  # restart: attempt 2
    assert (old["attempts"], new["attempts"]) == (1, 2)
    facts = [ExtractedFact(ref="a", text="Python", nodeType="Skill")]
    with pytest.raises(StaleClaim):
        svc.store.add_extraction(facts, [], "paste", 13, 1, {}, finish=(doc["id"], 1, 0))
    assert svc.store.facts() == [] and svc.store.finish_document(doc["id"], 1, facts=1) is False
    svc.store.requeue_document(doc["id"], 1)  # late requeue of the old claim is a no-op
    assert svc.store.document(doc["id"])["status"] == "processing"
    assert len(svc.store.add_extraction(facts, [], "paste", 13, 1, {}, finish=(doc["id"], 2, 0))) == 1
    got = svc.store.document(doc["id"])
    assert got["status"] == "done" and got["facts"] == 1 and len(svc.store.facts()) == 1


def test_interrupted_after_extraction_does_not_duplicate(make):
    gate = GateRouter(ONE)
    svc, _r, client = make(router=gate)
    did = post(client).json()["document"]["id"]
    client.portal.call(gate.entered.wait)
    client.portal.call(svc.stop)
    client.portal.call(gate.release.set)
    client.portal.call(svc.start)
    client.drain()
    assert client.get(f"{URL}/{did}").json()["status"] == "done"
    assert len(client.get("/v1/profile/facts").json()["facts"]) == 1


def test_stored_documents_are_capped(make, monkeypatch):
    from mye_profile import store as store_mod
    monkeypatch.setattr(store_mod, "MAX_DOCUMENTS", 3)
    _svc, _r, client = make(ONE)
    for i in range(3):
        assert post(client, f"Distinct note number {i} about my skills.").status_code == 202
        client.drain()
    r = post(client, "One more distinct note about my skills.")
    assert r.status_code == 409 and r.json()["error"]["code"] == "too_many_documents"
    assert "delete old documents" in r.json()["error"]["message"]
    assert post(client, "Distinct note number 1 about my skills.").status_code == 200  # reuse still fine
    assert post(client, "\n".join(SENSITIVE.values())).status_code == 409  # empty documents count too
    assert len(client.get(URL).json()["documents"]) == 3


def test_retry_respects_active_cap(make, monkeypatch):
    monkeypatch.setattr(service_mod, "MAX_ACTIVE_DOCUMENTS", 1)
    gate = GateRouter("nope", "nope", ONE)
    svc, _r, client = make(router=gate)
    failed, _ = svc.store.add_document(source="paste", text="x", sha256="2" * 64, kept=1, dropped={}, max_active=5)[0], 0
    did = svc.store.documents()[0]["id"]
    svc.store.claim_document()
    svc.store.finish_document(did, 1, error=("internal", "processing failed"))
    post(client, "Another distinct note about my skills.")  # occupies the single active slot
    client.portal.call(gate.entered.wait)
    r = client.post(f"{URL}/{did}/retry")
    assert failed == "created" and r.status_code == 409 and r.json()["error"]["code"] == "too_many_documents"
    client.portal.call(gate.release.set)
    client.drain()


@pytest.mark.parametrize("label", ["diagnosed-adhd", "i-am-32-years-old", "my wife zqfamily", "", "  "])
def test_sensitive_source_labels_become_paste(make, label, caplog):
    svc, router, client = make(ONE)
    caplog.set_level(logging.DEBUG)
    r = post(client, GOOD, source=label) if label.strip() else client.post("/v1/profile/import", json={"text": GOOD})
    client.drain()
    assert r.json()["document"]["source"] == "paste"
    blob = "\n".join([client.get(URL).text, caplog.text, router.prompts(), repr(svc.store.import_log()),
                      "\n".join(svc.store._c.iterdump())])
    for needle in ("adhd", "32-years", "zqfamily", "32 years"):
        assert needle not in blob


def test_clean_source_label_is_kept(make):
    _svc, _r, client = make(ONE)
    assert post(client, GOOD, source="Linkedin Export").json()["document"]["source"] == "linkedin-export"


def test_document_responses_are_no_store(make):
    _svc, _r, client = make(ONE)
    r = post(client)
    did = r.json()["document"]["id"]
    client.drain()
    for resp in (r, client.get(URL), client.get(f"{URL}/{did}")):
        assert resp.headers["cache-control"] == "no-store"
