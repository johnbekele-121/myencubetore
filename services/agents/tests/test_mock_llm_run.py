"""A full pipeline run driven by the Node mock model (tools/mock-llm.mjs) over HTTP: the model the platform
smoke and the browser tests use. It must agree with the Python doubles: all ok, none rejected, `go`."""

from __future__ import annotations

import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest
from mye_agents.fakes import FakeGraph, OfflineFetcher, OfflineSearch, fake_engine, offline_graph
from mye_agents.llm.config import ProviderConfig, Secret
from mye_agents.llm.http import aclose_shared
from mye_agents.orchestrator import Pipeline, RunRequest, ToolDeps
from mye_agents.router import Router
from mye_agents.sinks import BundleSink
from mye_kit.engine import EngineClient, LocalTransport
from mye_kit.events import LocalBus

MOCK = Path(__file__).resolve().parents[3] / "tools" / "mock-llm.mjs"
KEY = "sk-test-0000000000000000"
ROUTING = {"tiers": {"fast": {"maxTokens": 2048}, "standard": {"maxTokens": 4096},
                     "deep": {"maxTokens": 8192}}, "prices": {}, "budget": {"dailyTokensPerUser": 0}}


@pytest.fixture
def mock_url():
    if shutil.which("node") is None:
        pytest.skip("node is not installed")
    proc = subprocess.Popen(["node", str(MOCK)], stdout=subprocess.PIPE, text=True)  # noqa: S603, S607
    try:
        line = proc.stdout.readline()
        m = re.search(r"http://127\.0\.0\.1:\d+", line)
        assert m, line
        yield m.group(0)
    finally:
        proc.terminate()
        proc.wait(timeout=10)


async def test_node_mock_run_ends_in_go_with_nothing_rejected(mock_url):
    pytest.importorskip("mye_engine")
    cfg = ProviderConfig(id="mock", protocol="openai", base_url=f"{mock_url}/v1", api_key=Secret(KEY),
                         models={"fast": "mock-small", "standard": "mock-small", "deep": "mock-small"})
    bus, sink = LocalBus(), BundleSink()
    tools = ToolDeps(engine=EngineClient(LocalTransport(fake_engine())), search=OfflineSearch(),
                     fetcher=OfflineFetcher(), graph=FakeGraph(graph=offline_graph()))
    pipe = Pipeline(router=Router([cfg], routing=ROUTING), publisher=bus, sink=sink, tools=tools)
    try:
        res = await pipe.run(RunRequest(
            run_id="run-mock", idea_id="cargo-bikes", user_id="u1", scenario={"market": "NL",
                                                                              "funding": "bootstrapped"},
            raw_idea="Cargo-bike rental for small shops that deliver locally"))
    finally:
        await aclose_shared()
    assert res.ok and not res.failed and not res.rejected
    a = sink.assessment
    assert a["verdict"] == "go" and a["confidence"] in ("medium", "high")
    assert a["assessed"] == a["total"] == 9 and a["dealbreakers"] == [] and a["overall"] >= a["gate"]
    report = sink.bundle()["report"]
    assert len(report["sources"]) == 21
    assert all(f["id"].startswith(f"f-{f['persona']}-") for f in report["findings"])
    ic_tools = [e["tool"] for e in bus.events if e["type"] == "tool.call" and e.get("agentId") == "ic"]
    assert ic_tools[0] == "engine_score"
    # redaction: the key never reaches events or the bundle
    assert KEY not in json.dumps(bus.events) and KEY not in json.dumps(sink.bundle())
