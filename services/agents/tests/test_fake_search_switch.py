"""MYE_FAKE_SEARCH serves made-up pages as evidence: honoured only with the built-in fake model or loopback
providers; with any other provider the run refuses to start (no fallback, no override)."""

from __future__ import annotations

import logging
from types import SimpleNamespace

import pytest
from mye_agents.fakes import FakeProvider, OfflineFetcher, OfflineSearch, fake_engine, offline_scripts
from mye_agents.llm.config import ProviderConfig
from mye_agents.router import Router
from mye_agents.server import FakeSearchRefused, ServerSettings, _State, create_app
from mye_agents.sinks import BundleSink
from mye_kit.engine import EngineClient, LocalTransport
from settings_fakes import make_service
from starlette.testclient import TestClient

TOKEN = "fake-token-0000000000000000000000000000"  # noqa: S105
AUTH = {"authorization": f"Bearer {TOKEN}"}
BODY = {"ideaId": "night-meals", "raw": "Surplus restaurant meals for night-shift workers",
        "scenario": {"market": "US", "funding": "bootstrapped"}, "personas": ["intake"]}


def router_for(*urls: str) -> Router:
    cfgs = [ProviderConfig(id=f"p{i}", protocol="openai", base_url=u, api_key=None,
                           models={"fast": "m", "standard": "m", "deep": "m"}) for i, u in enumerate(urls)]
    return Router(cfgs, routing={"budget": {"dailyTokensPerUser": 0}, "tiers": {}},
                  factory=lambda c: FakeProvider(offline_scripts()))


def stub(*, fake_llm=False, fake_search=True, svc=None, urls=()):
    s = SimpleNamespace(
        settings=ServerSettings(internal_token=TOKEN, fake_llm=fake_llm, fake_search=fake_search),
        settings_service=svc, get_router=lambda: router_for(*urls))
    s._require_fake_models_only = lambda x: _State._require_fake_models_only(s, x)
    return s


def test_fake_llm_with_switch_gets_the_offline_doubles():
    search, fetcher, backend = _State.run_tools(stub(fake_llm=True, urls=("https://api.example.com/v1",)))
    assert isinstance(search, OfflineSearch) and isinstance(fetcher, OfflineFetcher) and backend == "fake"


@pytest.mark.parametrize("url", ["http://127.0.0.1:5000/v1", "http://localhost:5000/v1", "http://[::1]:5000/v1"])
def test_loopback_provider_with_switch_gets_the_offline_doubles(url):
    search, _f, backend = _State.run_tools(stub(svc=object(), urls=(url,)))
    assert isinstance(search, OfflineSearch) and backend == "fake"


@pytest.mark.parametrize("urls", [("https://api.openai.com/v1",), ("http://127.0.0.1:5000/v1", "https://api.anthropic.com"),
                                  ("http://localhost.evil.example/v1",), ("http://10.0.0.5:8000/v1",)])
def test_any_other_provider_with_switch_refuses_and_names_the_variable(urls):
    with pytest.raises(FakeSearchRefused, match="MYE_FAKE_SEARCH"):
        _State.run_tools(stub(svc=object(), urls=urls))


def test_switch_unset_does_not_offer_the_doubles(monkeypatch):
    s = stub(fake_search=False, svc=object(), urls=("https://api.openai.com/v1",))
    s.search_factory = SimpleNamespace(build=lambda user: ("real-search", "real-fetcher", "brave"))
    s._offline_fetcher = None
    assert _State.run_tools(s) == ("real-search", "real-fetcher", "brave")


def app_with(url: str, caplog=None):
    svc = make_service()
    app = create_app(
        settings=ServerSettings(internal_token=TOKEN, fake_llm=True, fake_search=True),
        provider_factory=lambda: router_for(url), publisher=SimpleNamespace(publish=lambda *a, **k: {}),
        sink_factory=BundleSink, engine_factory=lambda: EngineClient(LocalTransport(fake_engine())),
        settings_service=svc)
    return TestClient(app, base_url="http://127.0.0.1:4600")


def test_run_start_is_refused_with_a_real_provider_and_accepted_with_loopback():
    with app_with("https://api.openai.com/v1") as c:
        r = c.post("/v1/runs", json=BODY, headers=AUTH)
        assert r.status_code == 409 and "MYE_FAKE_SEARCH" in r.json()["error"]
    with app_with("http://127.0.0.1:5000/v1") as c:
        assert c.post("/v1/runs", json=BODY, headers=AUTH).status_code == 202


def test_startup_logs_the_switch_at_warning_level(caplog):
    caplog.set_level(logging.WARNING)
    with app_with("http://127.0.0.1:5000/v1"):
        pass
    assert any("MYE_FAKE_SEARCH=1" in r.getMessage() and r.levelno == logging.WARNING for r in caplog.records)
