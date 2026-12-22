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
BASE = "http://127.0.0.1:4600"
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


def test_health_is_open_and_minimal():
    app, _ = make()
    with TestClient(app, base_url=BASE) as c:
        r = c.get("/health")
        assert r.status_code == 200
        assert set(r.json()) <= {"ok", "version"} and r.json()["ok"] is True


@pytest.mark.parametrize(
    "host", ["evil.example", "127.0.0.1", "127.0.0.1:4601", "localhost", "127.0.0.1.evil:4600"])
def test_host_check_421_before_auth_including_health(host):
    app, _ = make()
    with TestClient(app, base_url=BASE) as c:
        assert c.get("/health", headers={"host": host}).status_code == 421
        assert c.post("/v1/runs", json=BODY, headers={**AUTH, "host": host}).status_code == 421
        assert c.post("/v1/runs", json=BODY, headers={"host": host}).status_code == 421  # not 401


def test_host_check_allows_localhost_and_injected_port():
    app, _ = make()
    with TestClient(app, base_url=BASE) as c:
        assert c.get("/health", headers={"host": "localhost:4600"}).status_code == 200
    app2 = create_app(settings=ServerSettings(internal_token=TOKEN, fake_llm=True, port=5123),
                      provider_factory=fake_router, publisher=RecordingPublisher())
    with TestClient(app2, base_url="http://127.0.0.1:5123") as c:
        assert c.get("/health").status_code == 200
        assert c.get("/health", headers={"host": "127.0.0.1:4600"}).status_code == 421


def test_internal_token_registered_for_redaction():
    from mye_kit.redact import redact

    tok = "zz-unique-internal-token-1234567890abcd"
    ServerSettings(internal_token=tok)
    assert tok not in redact(f"echo {tok}")


@pytest.mark.parametrize("headers", [{}, {"authorization": "Bearer wrong"}, {"authorization": TOKEN},
                                     {"authorization": "Bearer " + TOKEN + "x"}])
def test_auth_required(headers):
    app, _ = make()
    with TestClient(app, base_url=BASE) as c:
        assert c.post("/v1/runs", json=BODY, headers=headers).status_code == 401
        assert c.get("/v1/runs/run-x", headers=headers).status_code == 401
        assert c.post("/v1/runs/run-x/cancel", headers=headers).status_code == 401
        assert c.get("/v1/profile/health", headers=headers).status_code == 401


def test_profile_health_under_auth():
    app, _ = make()
    with TestClient(app, base_url=BASE) as c:
        r = c.get("/v1/profile/health", headers=AUTH)
        assert r.status_code == 200 and r.json() == {"ok": True}


def test_validation_422():
    app, _ = make()
    with TestClient(app, base_url=BASE) as c:
        r = c.post("/v1/runs", json={**BODY, "raw": "short"}, headers=AUTH)
        assert r.status_code == 422 and r.json()["messages"]
        assert c.post("/v1/runs", content=b"{nope", headers=AUTH).status_code == 422
        assert c.post("/v1/runs", json={**BODY, "personas": ["nobody"]}, headers=AUTH).status_code == 422
        assert c.post("/v1/runs", json={**BODY, "extra": 1}, headers=AUTH).status_code == 422
        r = c.post("/v1/runs", json={**BODY, "raw": "   short   "}, headers=AUTH)
        assert r.status_code == 422
        dup = c.post("/v1/runs", json={**BODY, "personas": ["intake", "intake"]}, headers=AUTH)
        assert dup.status_code == 422
        assert c.post("/v1/runs", content=b"x" * 70_000, headers=AUTH).status_code == 413


def test_happy_path_runs_to_done():
    app, pub = make()
    with TestClient(app, base_url=BASE) as c:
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
    with TestClient(app, base_url=BASE) as c:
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
    with TestClient(app, base_url=BASE) as c:
        assert c.post("/v1/runs", json=BODY, headers=AUTH).status_code == 202
    assert pub.closed
    assert any(t == "run.error" for _, t, _ in pub.events)


def test_tracked_runs_bounded():
    app, _ = make(max_runs=1000)
    with TestClient(app, base_url=BASE) as c:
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
    with TestClient(app, base_url=BASE) as c:
        r = c.post("/v1/runs", json={**BODY, "raw": "x"}, headers=AUTH)
        assert TOKEN not in r.text
        with contextlib.suppress(Exception):
            assert TOKEN not in c.get("/health").text


def test_validation_failure_before_start_publishes_run_error():
    class Boom:
        def __init__(self):
            raise ValueError("bad sink url token=" + TOKEN)

    app, pub = make(sink_factory=Boom)
    with TestClient(app, base_url=BASE) as c:
        run_id = c.post("/v1/runs", json=BODY, headers=AUTH).json()["runId"]
        st = wait_state(c, run_id, {"done", "error"})
    assert st["error"]["code"] == "validation" and TOKEN not in st["error"]["message"]
    errs = [(r, p) for r, t, p in pub.events if t == "run.error"]
    assert len(errs) == 1 and errs[0][0] == run_id
    assert errs[0][1]["code"] == "validation" and TOKEN not in errs[0][1]["message"]


def test_single_run_error_when_pipeline_already_published():
    class FailingSink(BundleSink):
        async def init_report(self, report):
            raise RuntimeError("sink down")

    app, pub = make(sink_factory=FailingSink)
    with TestClient(app, base_url=BASE) as c:
        run_id = c.post("/v1/runs", json=BODY, headers=AUTH).json()["runId"]
        wait_state(c, run_id, {"done", "error"})
    assert len([1 for r, t, _ in pub.events if t == "run.error" and r == run_id]) == 1


async def test_cancel_before_task_starts_finishes_record_and_publishes():
    import httpx
    from mye_agents.server import RunRecord

    app, pub = make(max_runs=1)
    state = app.state.mye
    rec = RunRecord(run_id="run-pending", idea_id="night-meals", started_at="2026-01-01T00:00:00.000Z")
    rec.task = asyncio.get_running_loop().create_future()  # a task that never started
    state.runs[rec.run_id] = rec
    assert state.active_count() == 1
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url=BASE) as c:
        r = await c.post("/v1/runs/run-pending/cancel", headers=AUTH)
    assert r.status_code == 200 and r.json()["state"] == "error"
    assert r.json()["error"] == {"code": "internal", "message": "cancelled"}
    assert state.active_count() == 0
    assert [(i, t) for i, t, _ in pub.events if t == "run.error"] == [("run-pending", "run.error")]


def _real_mode_app(monkeypatch, settings_service=None):
    import mye_agents.server as server_mod

    def no_vault():
        raise RuntimeError("vault unavailable in this test")

    monkeypatch.setattr(server_mod, "_default_settings_service", no_vault)
    pub = RecordingPublisher()
    app = create_app(
        settings=ServerSettings(internal_token=TOKEN, max_runs=2, fake_llm=False),
        provider_factory=fake_router, publisher=pub, sink_factory=BundleSink,
        engine_factory=lambda: EngineClient(LocalTransport(fake_engine())),
        settings_service=settings_service)
    return app, pub


@pytest.mark.parametrize("with_service", [False, True])
def test_real_mode_run_builds_search_tools(monkeypatch, with_service):
    """Real (non-fake) runs build search tools from the settings service, or fall back to search off
    when the vault could not open; neither path may crash the run."""
    from settings_fakes import make_service

    app, pub = _real_mode_app(monkeypatch, make_service() if with_service else None)
    with TestClient(app, base_url=BASE) as client:
        r = client.post("/v1/runs", json=BODY, headers=AUTH)
        assert r.status_code == 202, r.text
        run_id = r.json()["runId"]
        assert wait_state(client, run_id, {"done", "error"})["state"] == "done"
    assert not any(t == "run.error" for _, t, _ in pub.events)
