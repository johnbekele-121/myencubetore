from __future__ import annotations

import json
import re

import pytest
from mye_agents import pipeline
from mye_agents.orchestrator import Pipeline
from mye_agents.pipeline import format_event, main, parse_args, slugify
from mye_kit.engine import InProcessTransport


def _skip_if_stub(fn, *args):
    try:
        return fn(*args)
    except NotImplementedError:
        pytest.skip("orchestrator.Pipeline is a stub (NotImplementedError); re-run after WP6a")


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch):
    for k in ("ANTHROPIC_API_KEY", "OPENAI_API_KEY", "MYE_LLM_BASE_URL", "MYE_LLM_API_KEY", "MYE_LLM_MODEL",
              "MYE_MAX_CONCURRENCY"):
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
    assert main(["A valid idea for testing", "--quiet"]) == 2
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


def test_real_run_uses_in_process_engine_and_hides_keys(monkeypatch, capsys):
    key = "sk-ant-api03-FAKE000000000000"
    monkeypatch.setenv("ANTHROPIC_API_KEY", key)
    seen = {}
    real = pipeline.Router.from_env

    def fake_build(fake):
        r = real()
        seen["router"] = r
        return r

    monkeypatch.setattr(pipeline, "build_router", fake_build)

    async def boom(self, req):
        seen["engine"] = self.tools.engine.transport
        raise RuntimeError(f"upstream said {key}")

    monkeypatch.setattr(Pipeline, "run", boom)
    code = main(["idea about pets"])
    cap = capsys.readouterr()
    assert code == 1
    assert isinstance(seen["engine"], InProcessTransport)
    assert "key set" in cap.out and "anthropic" in cap.out
    assert key not in cap.out + cap.err and "SYNTHETICKEY" not in cap.out + cap.err
    assert "\u2026" not in cap.out and "..." not in cap.out.split("providers:")[1].splitlines()[0]
    assert "run failed" in cap.err


def test_summary_prints_rejected_and_redacts(monkeypatch, capsys):
    from mye_agents.orchestrator import RunResult

    key = "sk-ant-api03-FAKE000000000000"

    async def fake_run(self, req):
        return RunResult(run_id=req.run_id, ok=False, version=2, error=f"bad {key}", error_code="internal",
                         rejected=[{"persona": "market", "error": f"cites unknown source(s) 9 {key}"}])

    monkeypatch.setattr(Pipeline, "run", fake_run)
    code = main(["idea about pets", "--fake"])
    out = capsys.readouterr().out
    assert code == 1
    assert "rejected patches: 1" in out and "market: cites unknown source(s) 9" in out
    assert "SYNTHETICKEY" not in out and "[REDACTED]" in out


def test_api_plain_http_non_loopback_refused(capsys):
    assert main(["idea about pets", "--fake", "--quiet", "--api", "http://api.example.com"]) == 2
    assert "non-https" in capsys.readouterr().err


def test_short_idea_is_a_usage_error(capsys):
    from mye_agents.pipeline import main

    assert main(["too short", "--fake", "--quiet"]) == 2
    err = capsys.readouterr().err
    assert "at least 10 characters" in err
    assert "Traceback" not in err


def test_missing_engine_module_is_a_one_line_error_with_exit_2(monkeypatch, capsys):
    from mye_kit.engine import EngineError, InProcessTransport

    def gone(self, envelope):
        raise EngineError("engine_unavailable: run `uv sync --all-packages`")

    monkeypatch.setattr(InProcessTransport, "send", gone)
    code = main(["Cargo-bike rental for small shops", "--fake", "--quiet"])
    err = capsys.readouterr().err
    assert code == 2 and "mye_engine" in err and "uv sync --all-packages" in err
    assert "Traceback" not in err and len(err.strip().splitlines()) == 1
