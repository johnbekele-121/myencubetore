from __future__ import annotations

import json
import re

import pytest
from mye_agents import pipeline
from mye_agents.orchestrator import Pipeline
from mye_agents.pipeline import format_event, main, parse_args, slugify


def _skip_if_stub(fn, *args):
    try:
        return fn(*args)
    except NotImplementedError:
        pytest.skip("orchestrator.Pipeline is a stub (NotImplementedError); re-run after WP6a")


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch):
    for k in ("ANTHROPIC_API_KEY", "OPENAI_API_KEY", "MYE_LLM_BASE_URL", "MYE_LLM_API_KEY", "MYE_LLM_MODEL",
              "MYE_ENGINE_URL", "MYE_MAX_CONCURRENCY"):
        monkeypatch.delenv(k, raising=False)


def test_defaults_and_slug(monkeypatch):
    a = parse_args(["Surplus Restaurant Food!"])
    assert (a.market, a.funding, a.concurrency, a.personas) == ("US", "bootstrapped", 5, None)
    assert re.fullmatch(r"[a-z0-9-]{3,40}-[0-9a-f]{6}", a.idea_id)
    assert a.idea_id.startswith("surplus-restaurant-food-")
    monkeypatch.setenv("MYE_MAX_CONCURRENCY", "2")
    assert parse_args(["x", "--personas", "intake, market"]).concurrency == 2
    assert parse_args(["x", "--personas", "intake, market"]).personas == ["intake", "market"]
    assert re.fullmatch(r"[a-z0-9-]{3,40}", slugify("!!") ) is not None
    assert len(slugify("a" * 200)) <= 47


def test_bad_funding_is_usage_error():
    assert main(["idea", "--funding", "nope"]) == 2


def test_missing_provider_exit_2(capsys):
    assert main(["idea", "--quiet"]) == 2
    err = capsys.readouterr().err
    assert "ANTHROPIC_API_KEY" in err and "OPENAI_API_KEY" in err and "MYE_LLM_BASE_URL" in err
    assert "Traceback" not in err


def test_format_event_each_type():
    f = lambda ev, **k: format_event({"runId": "r", "seq": 0, **ev}, 0.42, **k)  # noqa: E731
    assert f({"type": "agent.started", "agentId": "market"}) == "[+0.42s] market       ▶ started"
    assert f({"type": "tool.call", "agentId": "market", "tool": "web_search", "summary": "q"}) \
        == "[+0.42s] market       → web_search q"
    assert f({"type": "tool.result", "agentId": "market", "ok": True, "ms": 120}) \
        == "[+0.42s] market       ✓ 120ms"
    assert "✗ 120ms" in f({"type": "tool.result", "agentId": "market", "ok": False, "ms": 120})
    assert f({"type": "agent.done", "agentId": "market", "ok": True, "durationMs": 4100}) \
        == "[+0.42s] market       ■ done 4.1s"
    assert f({"type": "agent.done", "agentId": "market", "ok": False, "durationMs": 1, "error": "boom"}) \
        == "[+0.42s] market       ✗ failed: boom"
    patch = {"author": {"kind": "persona", "id": "market"}, "ops": [1, 2, 3]}
    assert f({"type": "report.patch.proposed", "patch": patch}) == "[+0.42s] market       ✎ patch (3 ops)"
    assert f({"type": "text.delta", "agentId": "market", "text": "hi"}) is None
    delta = {"type": "text.delta", "agentId": "market", "text": "hi"}
    assert f(delta, stream_text=True).endswith("market       hi")
    assert "done, failed: cfo" in f({"type": "run.done", "failed": ["cfo"]})
    assert "error [budget]: out" in f({"type": "run.error", "code": "budget", "message": "out"})
    assert f({"type": "ui.action"}) is None


def test_full_fake_run_writes_bundle(tmp_path, capsys):
    out = tmp_path / "run.json"
    code = _skip_if_stub(main, ["Surplus food for night workers", "--fake", "--quiet", "--out", str(out)])
    assert code == 0
    b = json.loads(out.read_text())
    assert b["report"] and len(b["patches"]) >= 11
    assert {p["author"]["id"] for p in b["patches"]} >= {"intake", "market", "ic"}
    assert "sk-ant" not in out.read_text()


def test_fake_subset(tmp_path):
    out = tmp_path / "run.json"
    assert _skip_if_stub(main, ["idea about pets", "--fake", "--quiet", "--personas", "intake,market",
                                "--out", str(out)]) == 0
    b = json.loads(out.read_text())
    assert 2 <= len(b["patches"]) < 11


def test_json_output_is_events_with_increasing_seq(capsys):
    code = _skip_if_stub(main, ["idea about pets", "--fake", "--json", "--personas", "intake"])
    assert code == 0
    lines = [ln for ln in capsys.readouterr().out.splitlines() if ln.strip()]
    evs = [json.loads(ln) for ln in lines]
    seqs = [e["seq"] for e in evs]
    assert seqs == sorted(seqs) and len(set(seqs)) == len(seqs)
    assert evs[-1]["type"] in ("run.done", "run.error")


def test_pipeline_stub_marker():
    assert Pipeline is not None and pipeline.main is main
