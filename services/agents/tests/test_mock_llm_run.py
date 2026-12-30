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


async def _bundle_with_scored_market(score: int) -> BundleSink:
    """A report at version 3: market scored, plus one founder-answer finding on market (stamped with its
    question and verdict, as services/api does when it files an answer)."""
    from mye_agents.skeleton import build_skeleton
    from mye_kit.contracts import ReportPatch

    sink = BundleSink()
    idea = "Cargo-bike rental for small shops that deliver locally"
    await sink.init_report(build_skeleton("cargo-bikes", idea, {"market": "NL", "funding": "bootstrapped"}))

    def patch(ops):
        return ReportPatch.model_validate({
            "ideaId": "cargo-bikes", "baseVersion": sink.view.version, "reason": "seed",
            "author": {"kind": "persona", "id": "market"}, "ops": ops})

    find = {"op": "addFinding", "finding": {
        "id": "f-market-shops", "persona": "market", "dimension": "market",
        "text": "About 400 shops deliver.",
        "grounding": {"kind": "estimate", "method": "city directory count"}}}
    set_score = {"op": "setScore", "dimension": "market", "score": score, "evidenceIds": ["f-market-shops"],
                 "rationale": "Reachable buyers number in the low thousands, which fits Solid local.",
                 "wouldChange": "A public dataset with tens of thousands of buyers would move it up."}
    answer = {"op": "addFinding", "finding": {
        "id": "f-market-a-q1-0", "persona": "market", "dimension": "market", "founderInput": True,
        "text": "Founder reports two paying canteens.",
        "grounding": {"kind": "estimate", "method": "founder answer"},
        "answer": {"questionId": "q1", "verdict": "accepted"}}}
    for ops in ([find, set_score], [answer]):
        assert (await sink.apply(patch(ops))).ok
    return sink


async def _rescore_over_mock(mock_url, score: int):
    from mye_agents.rescore import run_rescore
    from mye_kit.contracts import RescoreRequest

    cfg = ProviderConfig(id="mock", protocol="openai", base_url=f"{mock_url}/v1", api_key=Secret(KEY),
                         models={"fast": "mock-small", "standard": "mock-small", "deep": "mock-small"})
    sink = await _bundle_with_scored_market(score)
    bus = LocalBus()
    tools = ToolDeps(engine=EngineClient(LocalTransport(fake_engine())), search=None, fetcher=None,
                     graph=FakeGraph(graph=offline_graph()))
    req = RescoreRequest.model_validate({
        "ideaId": "cargo-bikes", "runId": "rescore-0123456789ab", "persona": "market",
        "dimensionKey": "market",
        "answers": [{"questionId": "q1", "question": "Which canteens?", "answer": "Two paying canteens.",
                     "verdict": "accepted", "findingIds": ["f-market-a-q1-0"]}]})
    try:
        res = await run_rescore(req, router=Router([cfg], routing=ROUTING), publisher=bus, sink=sink,
                                tools=tools, user_id="u1")
    finally:
        await aclose_shared()
    return res, sink, bus


async def test_node_mock_rescore_moves_the_score_by_one_through_the_real_engine(mock_url):
    pytest.importorskip("mye_engine")
    res, sink, bus = await _rescore_over_mock(mock_url, 6)
    assert res.ok and res.outcome == "patched", res.error
    market = next(d for d in sink.view.snapshot()["dimensions"] if d["key"] == "market")
    assert market["score"] == 7
    assert bus.events[0]["type"] == "run.started" and bus.events[-1]["type"] == "run.done"


async def test_node_mock_rescore_is_unchanged_at_ten(mock_url):
    pytest.importorskip("mye_engine")
    res, sink, bus = await _rescore_over_mock(mock_url, 10)
    assert res.ok and res.outcome == "unchanged"
    assert next(d for d in sink.view.snapshot()["dimensions"] if d["key"] == "market")["score"] == 10
    assert "report.patch.proposed" not in [e["type"] for e in bus.events]


@pytest.mark.parametrize(("marker", "verdict", "passed"), [
    ("", "accepted", [True, True, True, True]),
    ("[mock:partial] ", "partial", [True, True, True, False]),
])
async def test_node_mock_partial_hook_fails_one_check_only_when_asked(mock_url, marker, verdict, passed):
    pytest.importorskip("mye_engine")
    from mye_agents.answers import EvaluateAnswerRequest, evaluate_answer

    cfg = ProviderConfig(id="mock", protocol="openai", base_url=f"{mock_url}/v1", api_key=Secret(KEY),
                         models={"fast": "mock-small", "standard": "mock-small", "deep": "mock-small"})
    sink = await _bundle_with_scored_market(6)
    req = EvaluateAnswerRequest.model_validate({
        "ideaId": "cargo-bikes", "answer": f"{marker}Two canteens pay for a weekly round.",
        "report": sink.bundle()["report"],
        "question": {"id": "q2", "ideaId": "cargo-bikes", "by": "market", "dimension": "Market",
                     "question": "Which canteens?", "why": "It sizes the first buyers.",
                     "rubric": ["Names them", "Says what was said", "Gives a count", "States a falsifier"],
                     "status": "open", "createdAt": "2026-01-01T00:00:00Z"}})
    try:
        out = await evaluate_answer(Router([cfg], routing=ROUTING), req, user_id="u1")
    finally:
        await aclose_shared()
    assert out["verdict"]["verdict"] == verdict
    assert [c["passed"] for c in out["verdict"]["checks"]] == passed
