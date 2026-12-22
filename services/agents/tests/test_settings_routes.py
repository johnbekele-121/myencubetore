from __future__ import annotations

import logging

import pytest
from mye_agents.fakes import FakeProvider, fake_engine, offline_scripts
from mye_agents.llm.config import load_routing
from mye_agents.router import Router
from mye_agents.server import MAX_BODY_BYTES, ServerSettings, create_app
from mye_agents.sinks import BundleSink
from mye_kit.engine import EngineClient, LocalTransport
from settings_fakes import HDR, KEY, FakeVault, make_service, provider_body
from starlette.testclient import TestClient

TOKEN = "fake-token-0000000000000000000000000000"  # noqa: S105
BASE = "http://127.0.0.1:4600"
AUTH = {"authorization": f"Bearer {TOKEN}"}


class Pub:
    def publish(self, run_id, type, **payload):
        return {}


def make(env=None, svc=None, provider_factory=None):
    svc = svc or make_service(env=env)
    app = create_app(
        settings=ServerSettings(internal_token=TOKEN, fake_llm=True), publisher=Pub(),
        sink_factory=BundleSink, engine_factory=lambda: EngineClient(LocalTransport(fake_engine())),
        settings_service=svc, provider_factory=provider_factory)
    return TestClient(app, base_url=BASE), svc


def body_with_key(pid="local", **kw):
    return provider_body(pid, apiKey=KEY, headers={"X-Org": HDR}, **kw)


def tier_body(p, m, fb=()):
    r = {"providerId": p, "model": m, "fallbacks": [{"providerId": a, "model": b} for a, b in fb]}
    return {"fast": r, "standard": r, "deep": r}


ROUTES = [
    ("GET", "/v1/settings"), ("POST", "/v1/settings/providers"), ("PUT", "/v1/settings/providers/local"),
    ("DELETE", "/v1/settings/providers/local"), ("POST", "/v1/settings/providers/local/test"),
    ("PUT", "/v1/settings/tiers"), ("PUT", "/v1/settings/limits"), ("PUT", "/v1/settings/search"),
]


@pytest.mark.parametrize(("method", "path"), ROUTES)
def test_401_without_token(method, path):
    c, _ = make()
    assert c.request(method, path, json={}).status_code == 401
    assert c.request(method, path, json={}, headers={"authorization": "Bearer wrong"}).status_code == 401


def test_host_check_applies():
    c, _ = make()
    assert c.get("/v1/settings", headers={**AUTH, "host": "evil.test:4600"}).status_code == 421


def test_get_defaults_and_env(caplog):
    c, _ = make(env={"OPENAI_API_KEY": "sk-openai-env-0000000000"})
    r = c.get("/v1/settings", headers=AUTH)
    assert r.status_code == 200
    j = r.json()
    assert j["source"]["providers"] == "env" and j["providers"][0]["id"] == "openai"
    assert "sk-openai-env" not in r.text


def test_provider_lifecycle_never_leaks_key(caplog):
    caplog.set_level(logging.DEBUG)
    c, svc = make()
    r = c.post("/v1/settings/providers", json=body_with_key(), headers=AUTH)
    assert r.status_code == 201
    p = r.json()["providers"][0]
    assert p["hasKey"] and p["keyLast4"] == KEY[-4:] and p["headers"] == ["X-Org"]
    assert c.post("/v1/settings/providers", json=body_with_key(), headers=AUTH).status_code == 409
    upd = c.put("/v1/settings/providers/local", json=provider_body("local", name="New"), headers=AUTH)
    assert upd.status_code == 200 and upd.json()["providers"][0]["name"] == "New"
    assert upd.json()["providers"][0]["hasKey"]  # omitted apiKey keeps the key
    assert c.put("/v1/settings/providers/other", json=provider_body("local"), headers=AUTH).status_code == 422
    assert c.put("/v1/settings/providers/nope", json=provider_body("nope"), headers=AUTH).status_code == 404
    g = c.get("/v1/settings", headers=AUTH)
    for text in (r.text, upd.text, g.text, caplog.text):
        assert KEY not in text and HDR not in text
    d = c.delete("/v1/settings/providers/local", headers=AUTH)
    assert d.status_code == 200 and d.json()["providers"] == []
    assert svc._vault.names("local") == []
    assert c.delete("/v1/settings/providers/local", headers=AUTH).status_code == 404


def test_422_messages_do_not_echo_input():
    c, _ = make()
    bad = provider_body("local", apiKey="short")  # < 8 chars
    r = c.post("/v1/settings/providers", json=bad, headers=AUTH)
    assert r.status_code == 422 and "short" not in r.text
    r = c.post("/v1/settings/providers", json=provider_body("local", baseUrl="http://evil.example.com"),
               headers=AUTH)
    assert r.status_code == 422 and r.json()["messages"]
    r = c.post("/v1/settings/providers", content=b"{not json", headers=AUTH)
    assert r.status_code == 400 and r.json() == {"error": "invalid json"}
    r = c.put("/v1/settings/limits", json={"maxRuns": 99}, headers=AUTH)
    assert r.status_code == 422


def test_body_cap():
    c, _ = make()
    big = provider_body("local", name="x" * (MAX_BODY_BYTES + 10))
    assert c.post("/v1/settings/providers", json=big, headers=AUTH).status_code == 413


def test_tiers_unknown_provider_422_and_ok():
    c, _ = make()
    c.post("/v1/settings/providers", json=provider_body("local"), headers=AUTH)
    r = c.put("/v1/settings/tiers", json=tier_body("ghost", "m"), headers=AUTH)
    assert r.status_code == 422 and "ghost" in r.text
    r = c.put("/v1/settings/tiers", json=tier_body("local", "llama"), headers=AUTH)
    assert r.status_code == 200 and r.json()["source"]["tiers"] == "saved"


def test_limits_partial_and_search():
    c, _ = make()
    r = c.put("/v1/settings/limits", json={"maxRuns": 3}, headers=AUTH)
    assert r.json()["limits"] == {"maxConcurrency": 5, "dailyTokenBudget": 0, "maxRuns": 3}
    assert c.put("/v1/settings/search", json={"backend": "tavily"}, headers=AUTH).status_code == 422
    r = c.put("/v1/settings/search", json={"backend": "tavily", "apiKey": KEY}, headers=AUTH)
    assert r.status_code == 200 and r.json()["search"]["hasKey"] and KEY not in r.text


def test_test_endpoint_unknown_404():
    c, _ = make()
    assert c.post("/v1/settings/providers/ghost/test", headers=AUTH).status_code == 404


def test_saved_change_reconfigures_live_router():
    fake_cfg_router = Router([], routing={"budget": {"dailyTokensPerUser": 0}, "tiers": {}},
                             factory=lambda c: FakeProvider(offline_scripts()))
    c, _ = make(provider_factory=lambda: fake_cfg_router)
    c.app.state.mye.get_router()  # instantiate + subscribe
    assert fake_cfg_router.candidates("standard") == []
    c.post("/v1/settings/providers", json=provider_body("local", models=[
        {"id": "llama", "tools": "native", "streaming": True}]), headers=AUTH)
    assert [cfg.id for cfg, _ in fake_cfg_router.candidates("standard")] == ["local"]
    c.put("/v1/settings/tiers", json=tier_body("local", "other"), headers=AUTH)
    assert [(cfg.id, m) for cfg, m in fake_cfg_router.candidates("standard")] == [("local", "other")]
    assert c.delete("/v1/settings/providers/local", headers=AUTH).status_code == 409  # a tier uses it
    c.put("/v1/settings/tiers", json=tier_body("local", "llama"), headers=AUTH)
    assert [(cfg.id, m) for cfg, m in fake_cfg_router.candidates("standard")] == [("local", "llama")]


def test_routing_default_loads():
    assert load_routing()["order"]
    assert FakeVault().names("x") == []


# ---------- error parity (the Node proxy mirrors these) ----------
def test_invalid_json_400_and_validation_422_shape():
    c, _ = make()
    r = c.put("/v1/settings/limits", content=b"{nope", headers=AUTH)
    assert r.status_code == 400 and r.json() == {"error": "invalid json"}
    r = c.put("/v1/settings/limits", json={"maxRuns": 99}, headers=AUTH)
    assert r.status_code == 422 and r.json()["error"] == "invalid request" and r.json()["messages"]


def test_put_limits_replaces_whole_object():
    c, _ = make()
    full = {"maxRuns": 3, "maxConcurrency": 9, "dailyTokenBudget": 7}
    c.put("/v1/settings/limits", json=full, headers=AUTH)
    r = c.put("/v1/settings/limits", json={"maxRuns": 4}, headers=AUTH)
    assert r.json()["limits"] == {"maxConcurrency": 5, "dailyTokenBudget": 0, "maxRuns": 4}


def test_env_provider_routes_and_origin():
    c, _ = make(env={"OPENAI_API_KEY": "sk-test-0000000000000000"})
    c.post("/v1/settings/providers", json=provider_body("local"), headers=AUTH)
    provs = {p["id"]: p["origin"] for p in c.get("/v1/settings", headers=AUTH).json()["providers"]}
    assert provs == {"local": "saved", "openai": "env"}
    r = c.delete("/v1/settings/providers/openai", headers=AUTH)
    assert r.status_code == 409 and r.json() == {
        "error": "provider comes from the environment", "messages": ["provider comes from the environment"]}
    r = c.put("/v1/settings/providers/openai", json=provider_body("openai"), headers=AUTH)
    assert r.status_code == 200
    assert {p["id"]: p for p in r.json()["providers"]}["openai"]["hasKey"] is False


def test_delete_provider_used_by_tier_409_and_retarget_422():
    c, _ = make()
    c.post("/v1/settings/providers", json=body_with_key(), headers=AUTH)
    c.put("/v1/settings/tiers", json=tier_body("local", "m"), headers=AUTH)
    r = c.delete("/v1/settings/providers/local", headers=AUTH)
    assert r.status_code == 409 and "fast, standard, deep" in r.json()["error"]
    r = c.put("/v1/settings/providers/local", headers=AUTH,
              json=provider_body("local", baseUrl="https://attacker.test/v1"))
    assert r.status_code == 422 and r.json() == {
        "error": "invalid request", "messages": ["re-enter the API key when changing the URL or protocol"]}
    assert KEY not in r.text


def test_reserved_id_and_metadata_url_422():
    c, _ = make()
    assert c.post("/v1/settings/providers", json=provider_body("none"), headers=AUTH).status_code == 422
    r = c.post("/v1/settings/providers", json=provider_body("x1", baseUrl="https://169.254.169.254/v1"),
               headers=AUTH)
    assert r.status_code == 422


def _boom(exc):
    def raiser(*a, **k):
        raise exc
    return raiser


@pytest.mark.parametrize(("exc", "status", "error"), [
    (TimeoutError(), 504, "timeout"),
    (ValueError("x"), 500, "internal error"),
])
def test_unexpected_errors_are_json(exc, status, error):
    c, svc = make()
    svc.load = _boom(exc)
    r = c.get("/v1/settings", headers=AUTH)
    assert r.status_code == status and r.json()["error"] == error


def test_vault_error_is_503_json():
    from mye_agents.vault import VaultError

    c, svc = make()
    svc.load = _boom(VaultError("master key mismatch"))
    r = c.get("/v1/settings", headers=AUTH)
    assert r.status_code == 503 and r.json() == {"error": "vault unavailable",
                                                 "messages": ["master key mismatch"]}


def test_corrupt_stored_section_is_not_a_500():
    c, svc = make()
    svc._db.execute("INSERT INTO settings VALUES (?,?,?,?)", ("local", "tiers", "{broken", "t"))
    svc._save("local", "limits", {"maxRuns": 99})
    r = c.get("/v1/settings", headers=AUTH)
    assert r.status_code == 200 and r.json()["source"]["tiers"] == "default"


def test_vault_cannot_open_gives_503_and_runs_still_work(monkeypatch, caplog):
    from mye_agents import server
    from mye_agents.vault import VaultError

    def bad_open(db):
        raise VaultError("OS keyring is unavailable")

    monkeypatch.setattr(server, "_open_vault", bad_open)
    monkeypatch.setenv("MYE_AGENTS_DB_PATH", ":memory:")
    app = create_app(settings=ServerSettings(internal_token=TOKEN, fake_llm=True), publisher=Pub(),
                     sink_factory=BundleSink,
                     engine_factory=lambda: EngineClient(LocalTransport(fake_engine())))
    with TestClient(app, base_url=BASE) as c:
        r = c.get("/v1/settings", headers=AUTH)
        assert r.status_code == 503
        assert r.json() == {"error": "vault unavailable", "messages": ["OS keyring is unavailable"]}
        r = c.post("/v1/runs", headers=AUTH, json={
            "ideaId": "idea-1", "raw": "A marketplace for second-hand climbing gear",
            "scenario": {"horizon": 12, "currency": "EUR", "mode": "bootstrapped"}})
        assert r.status_code in (202, 422)  # fake runs do not need the vault


def test_lifespan_builds_service_once_off_loop(monkeypatch):
    from mye_agents import server

    seen = []
    svc = make_service()
    monkeypatch.setattr(server, "_default_settings_service", lambda: seen.append(1) or svc)
    app = create_app(settings=ServerSettings(internal_token=TOKEN, fake_llm=False), publisher=Pub(),
                     sink_factory=BundleSink, provider_factory=lambda: None,
                     engine_factory=lambda: EngineClient(LocalTransport(fake_engine())))
    with TestClient(app, base_url=BASE) as c:
        c.get("/v1/settings", headers=AUTH)
        c.get("/v1/settings", headers=AUTH)
    assert seen == [1]
