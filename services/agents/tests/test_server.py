from __future__ import annotations

import asyncio
import contextlib

import pytest
from mye_agents.fakes import FakeProvider, fake_engine, offline_scripts
from mye_agents.llm.config import ProviderConfig
from mye_agents.router import Router
from mye_agents.server import MAX_TRACKED_RUNS, ServerSettings, create_app
from mye_agents.sinks import BundleSink
from mye_kit.engine import EngineClient, LocalTransport
from starlette.testclient import TestClient

TOKEN = "fake-token-0000000000000000000000000000"  # noqa: S105
AUTH = {"authorization": f"Bearer {TOKEN}"}
BODY = {"ideaId": "night-meals", "raw": "Surplus restaurant meals for night-shift workers",
        "scenario": {"market": "US", "funding": "bootstrapped"}, "personas": ["intake"]}


class RecordingPublisher:
    def __init__(self) -> None:
        self.events: list[tuple[str, str, dict]] = []
        self.started = self.closed = False

    def publish(self, run_id, type, **payload):
        self.events.append((run_id, type, payload))
        return {"runId": run_id, "type": type, **payload}

    async def start(self):
        self.started = True

    async def flush(self):
        return None

    async def aclose(self):
        self.closed = True


class GatedSink(BundleSink):
    """Blocks init_report until released (keeps a run active)."""

    def __init__(self, gate: asyncio.Event) -> None:
        super().__init__()
        self.gate = gate

    async def init_report(self, report):
        await self.gate.wait()
        return await super().init_report(report)


def fake_router() -> Router:
    cfg = ProviderConfig(id="fake", protocol="openai", base_url="http://fake", api_key=None,
                         models={"fast": "m", "standard": "m", "deep": "m"})
    return Router([cfg], routing={"budget": {"dailyTokensPerUser": 0}, "tiers": {}},
                  factory=lambda c: FakeProvider(offline_scripts()))


def make(sink_factory=BundleSink, max_runs=2, publisher=None):
    pub = publisher or RecordingPublisher()
    app = create_app(
        settings=ServerSettings(internal_token=TOKEN, max_runs=max_runs, fake_llm=True),
        provider_factory=fake_router, publisher=pub, sink_factory=sink_factory,
        engine_factory=lambda: EngineClient(LocalTransport(fake_engine())))
    return app, pub


def wait_state(client, run_id, states, timeout=10.0):
    import time

    end = time.monotonic() + timeout
    while time.monotonic() < end:
        r = client.get(f"/v1/runs/{run_id}", headers=AUTH).json()
        if r["state"] in states:
            return r
        time.sleep(0.02)
    raise AssertionError(f"run did not reach {states}: {r}")


def test_health_is_open_and_lists_names_only():
    app, _ = make()
    with TestClient(app) as c:
        r = c.get("/health")
        assert r.status_code == 200
        body = r.json()
        assert body["ok"] is True and body["fake"] is True and body["providers"] == ["fake"]


@pytest.mark.parametrize("headers", [{}, {"authorization": "Bearer wrong"}, {"authorization": TOKEN},
                                     {"authorization": "Bearer " + TOKEN + "x"}])
def test_auth_required(headers):
    app, _ = make()
    with TestClient(app) as c:
        assert c.post("/v1/runs", json=BODY, headers=headers).status_code == 401
        assert c.get("/v1/runs/run-x", headers=headers).status_code == 401
        assert c.post("/v1/runs/run-x/cancel", headers=headers).status_code == 401
        assert c.get("/v1/profile/health", headers=headers).status_code == 401


def test_profile_health_under_auth():
    app, _ = make()
    with TestClient(app) as c:
        r = c.get("/v1/profile/health", headers=AUTH)
        assert r.status_code == 200 and r.json() == {"ok": True}


def test_validation_422():
    app, _ = make()
    with TestClient(app) as c:
        r = c.post("/v1/runs", json={**BODY, "raw": "short"}, headers=AUTH)
        assert r.status_code == 422 and r.json()["messages"]
        assert c.post("/v1/runs", content=b"{nope", headers=AUTH).status_code == 422
        assert c.post("/v1/runs", json={**BODY, "personas": ["nobody"]}, headers=AUTH).status_code == 422
        assert c.post("/v1/runs", json={**BODY, "extra": 1}, headers=AUTH).status_code == 422
        assert c.post("/v1/runs", content=b"x" * 70_000, headers=AUTH).status_code == 413


def test_happy_path_runs_to_done():
    app, pub = make()
    with TestClient(app) as c:
        r = c.post("/v1/runs", json=BODY, headers=AUTH)
        assert r.status_code == 202
        started = r.json()
        assert started["ideaId"] == "night-meals" and started["runId"].startswith("run-")
        st = wait_state(c, started["runId"], {"done", "error"})
        assert st["state"] == "done", st
        assert st["version"] >= 2
        assert st["tokensIn"] > 0 and st["tokensOut"] > 0
        assert st["failed"] == [] and "endedAt" in st
        assert c.get("/v1/runs/run-unknown", headers=AUTH).status_code == 404
    assert pub.started and pub.closed
    types = [t for _, t, _ in pub.events]
    assert "run.started" in types and "run.done" in types


def test_busy_429_and_cancel():
    gate = asyncio.Event()
    app, pub = make(sink_factory=lambda: GatedSink(gate), max_runs=1)
    with TestClient(app) as c:
        first = c.post("/v1/runs", json=BODY, headers=AUTH).json()
        busy = c.post("/v1/runs", json=BODY, headers=AUTH)
        assert busy.status_code == 429 and busy.json() == {"error": "busy"}
        r = c.post(f"/v1/runs/{first['runId']}/cancel", headers=AUTH)
        assert r.status_code == 200
        body = r.json()
        assert body["state"] == "error"
        assert body["error"] == {"code": "internal", "message": "cancelled"}
        # slot freed
        assert c.post("/v1/runs", json=BODY, headers=AUTH).status_code == 202
        assert c.post("/v1/runs/run-unknown/cancel", headers=AUTH).status_code == 404
    errs = [p for _, t, p in pub.events if t == "run.error"]
    assert errs and errs[0]["message"] == "cancelled"
    gate.set()


def test_shutdown_cancels_running_and_closes_publisher():
    gate = asyncio.Event()
    app, pub = make(sink_factory=lambda: GatedSink(gate))
    with TestClient(app) as c:
        assert c.post("/v1/runs", json=BODY, headers=AUTH).status_code == 202
    assert pub.closed
    assert any(t == "run.error" for _, t, _ in pub.events)


def test_tracked_runs_bounded():
    app, _ = make(max_runs=1000)
    with TestClient(app) as c:
        for _ in range(MAX_TRACKED_RUNS + 5):
            r = c.post("/v1/runs", json=BODY, headers=AUTH)
            assert r.status_code == 202
            wait_state(c, r.json()["runId"], {"done", "error"})
        assert len(app.state.mye.runs) <= MAX_TRACKED_RUNS


def test_startup_refused_with_short_token():
    with pytest.raises(ValueError, match="at least 32"):
        ServerSettings(internal_token="short")  # noqa: S106
    with pytest.raises(ValueError):
        ServerSettings.from_env({})
    s = ServerSettings.from_env({"MYE_INTERNAL_TOKEN": TOKEN, "MYE_MAX_RUNS": "3", "MYE_FAKE_LLM": "1"})
    assert (s.max_runs, s.fake_llm, s.api_url, s.user_id) == (3, True, "http://127.0.0.1:4500", "local")
    assert TOKEN not in repr(s)


def test_local_refuses_short_token(monkeypatch, capsys):
    from mye_agents import local

    monkeypatch.setenv("MYE_INTERNAL_TOKEN", "short")
    assert local.main() == 2
    err = capsys.readouterr().err
    assert "32" in err and "short" not in err.replace("must be at least", "")


def test_local_binds_loopback_only(monkeypatch):
    import uvicorn
    from mye_agents import local

    seen = {}
    monkeypatch.setattr(uvicorn, "run", lambda app, **kw: seen.update(kw))
    monkeypatch.setenv("MYE_INTERNAL_TOKEN", TOKEN)
    monkeypatch.setenv("MYE_AGENTS_HOST", "0.0.0.0")  # noqa: S104
    monkeypatch.setenv("HOST", "0.0.0.0")  # noqa: S104
    monkeypatch.setenv("MYE_AGENTS_PORT", "4611")
    assert local.main() == 0
    assert seen["host"] == "127.0.0.1" and seen["port"] == 4611
    assert seen["log_level"] == "warning" and seen["reload"] is False and seen["lifespan"] == "on"


def test_token_never_in_responses():
    app, _ = make()
    with TestClient(app) as c:
        r = c.post("/v1/runs", json={**BODY, "raw": "x"}, headers=AUTH)
        assert TOKEN not in r.text
        with contextlib.suppress(Exception):
            assert TOKEN not in c.get("/health").text
