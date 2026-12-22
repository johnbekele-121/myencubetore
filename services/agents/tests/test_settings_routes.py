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
    assert r.status_code == 422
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
    c.delete("/v1/settings/providers/local", headers=AUTH)
    assert fake_cfg_router.candidates("standard") == []


def test_routing_default_loads():
    assert load_routing()["order"]
    assert FakeVault().names("x") == []
