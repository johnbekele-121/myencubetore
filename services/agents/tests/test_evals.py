from __future__ import annotations

import asyncio
import json
import shutil
from pathlib import Path

import pytest
import yaml
from mye_agents import evals
from mye_agents.fakes import FakeProvider
from mye_agents.personas import load_all
from mye_kit.contracts import PERSONA_IDS


@pytest.fixture
def evals_copy(tmp_path: Path) -> Path:
    dst = tmp_path / "evals"
    shutil.copytree(evals.evals_dir(), dst)
    return dst


def _edit(path: Path, fn) -> None:
    data = yaml.safe_load(path.read_text())
    fn(data)
    path.write_text(yaml.safe_dump(data))


# ---------- the shipped evals ----------
def test_every_persona_has_an_eval_file_of_3_to_8_cases():
    files = evals.load_all_files(evals.evals_dir())
    assert sorted(f.persona for f in files) == sorted(PERSONA_IDS)
    for f in files:
        assert 3 <= len(f.cases) <= 8, f.persona


def test_every_persona_covers_tool_discipline_and_a_rejection():
    for f in evals.load_all_files(evals.evals_dir()):
        refusals = [c for c in f.cases if c.expect.tools_refused]
        assert refusals, f"{f.persona}: no case where the runtime refuses a call"
        assert any(c.live for c in f.cases), f"{f.persona}: no live subset case"


def test_all_offline_cases_pass():
    card = asyncio.run(evals.run_offline(evals.load_all_files(evals.evals_dir())))
    failing = [(o.persona, o.case, o.failures) for o in card.outcomes if not o.passed]
    assert not failing
    assert card.ok and len(card.outcomes) >= 3 * len(PERSONA_IDS)


def test_eval_scripts_never_use_private_prototype_data():
    text = "".join(p.read_text() for p in evals.evals_dir().glob("*.yaml")).lower()
    for needle in ("prototype/local", "@gmail", "linkedin.com/in/"):
        assert needle not in text


def test_spec_declares_the_eval_file():
    for pid, persona in load_all().items():
        assert persona.spec.evals == f"{pid}.yaml"


# ---------- runner ----------
def test_cli_default_is_offline_and_exits_zero(capsys):
    assert evals.main([]) == 0
    out = capsys.readouterr().out
    assert "mye-evals offline" in out and "intake" in out and "cases passed" in out


def test_persona_filter(capsys):
    assert evals.main(["--persona", "ic", "--persona", "market"]) == 0
    out = capsys.readouterr().out
    assert " ic " in out and " market " in out and " intake " not in out


def test_json_output(capsys):
    assert evals.main(["--offline", "--json", "--persona", "intake"]) == 0
    data = json.loads(capsys.readouterr().out)
    assert data["mode"] == "offline" and data["ok"] is True
    assert data["personas"]["intake"] == {"passed": 5, "total": 5, "failures": []}


def test_failing_case_exits_one_with_reason(evals_copy: Path, capsys):
    def tweak(d):
        d["cases"][0]["expect"]["patches"] = 2

    _edit(evals_copy / "intake.yaml", tweak)
    assert evals.main(["--evals-dir", str(evals_copy), "--persona", "intake", "--json"]) == 1
    data = json.loads(capsys.readouterr().out)
    assert data["ok"] is False and data["personas"]["intake"]["passed"] == 4
    fail = data["personas"]["intake"]["failures"][0]
    assert fail["case"] == "strong-framing" and "1 accepted patches, expected 2" in fail["reasons"][0]


def test_failing_case_text_scorecard(evals_copy: Path, capsys):
    _edit(evals_copy / "ic.yaml", lambda d: d["cases"][0]["expect"].update(tools_refused=["web_search"]))
    assert evals.main(["--evals-dir", str(evals_copy), "--persona", "ic"]) == 1
    out = capsys.readouterr().out
    assert "FAIL ic" in out and "refused tools [] , expected ['web_search']".replace("[] ,", "[],") in out


def test_malformed_case_gives_a_clear_error(evals_copy: Path, capsys):
    def tweak(d):
        d["cases"][1]["expect"]["tools_refused"] = "web_search"  # must be a list
        d["cases"][2]["bogus"] = 1

    _edit(evals_copy / "market.yaml", tweak)
    assert evals.main(["--evals-dir", str(evals_copy), "--persona", "market"]) == 2
    err = capsys.readouterr().err
    assert "market.yaml" in err and "cases[1] (foreign-dimension-rejected).expect.tools_refused" in err
    assert "cases[2]" in err and "bogus" in err


def test_malformed_yaml_syntax(evals_copy: Path, capsys):
    (evals_copy / "tech.yaml").write_text("persona: tech\ncases: [unclosed\n")
    assert evals.main(["--evals-dir", str(evals_copy), "--persona", "tech"]) == 2
    assert "tech.yaml: invalid YAML at line" in capsys.readouterr().err


@pytest.mark.parametrize("n", [2, 9])
def test_case_count_bounds(evals_copy: Path, n: int):
    def tweak(d):
        d["cases"] = (d["cases"] * 2)[:n]
        for i, c in enumerate(d["cases"]):
            c["id"] = f"c{i}"

    _edit(evals_copy / "cfo.yaml", tweak)
    with pytest.raises(evals.EvalFileError, match="needs 3-8 cases"):
        evals.load_file(evals_copy / "cfo.yaml")


def test_duplicate_ids_wrong_persona_empty_step(evals_copy: Path):
    _edit(evals_copy / "cfo.yaml", lambda d: d["cases"][1].update(id=d["cases"][0]["id"]))
    with pytest.raises(evals.EvalFileError, match="duplicate case ids"):
        evals.load_file(evals_copy / "cfo.yaml")
    shutil.copy(evals.evals_dir() / "cfo.yaml", evals_copy / "cfo.yaml")
    _edit(evals_copy / "cfo.yaml", lambda d: d.update(persona="market"))
    with pytest.raises(evals.EvalFileError, match="must match the file name"):
        evals.load_file(evals_copy / "cfo.yaml")
    _edit(evals_copy / "ic.yaml", lambda d: d["cases"][0]["steps"].append({}))
    with pytest.raises(evals.EvalFileError, match="needs text or tool_calls"):
        evals.load_file(evals_copy / "ic.yaml")


def test_missing_file_and_unknown_persona(evals_copy: Path, capsys):
    (evals_copy / "redteam.yaml").unlink()
    assert evals.main(["--evals-dir", str(evals_copy)]) == 2
    assert "redteam: missing eval file" in capsys.readouterr().err
    assert evals.main(["--persona", "nobody"]) == 2
    assert "unknown persona(s): nobody" in capsys.readouterr().err


def test_runtime_error_is_a_failure(monkeypatch):
    async def boom(*a, **k):
        raise RuntimeError("provider exploded")

    monkeypatch.setattr(evals.AgentLoop, "run", boom)
    card = asyncio.run(evals.run_offline(evals.load_all_files(evals.evals_dir(), ["intake"])))
    assert not card.ok and "runtime error" in card.outcomes[0].failures[0]


# ---------- invariants catch what the tools let through ----------
def test_invariants_flag_violations_in_accepted_patches():
    owners = {"market": "market", "gtm": "bizdev"}
    patch = {"author": {"id": "market"}, "ops": [
        {"op": "adjustScore", "dimension": "gtm", "delta": 1, "evidence": "x"},
        {"op": "setThesis", "thesis": "a thesis that is long enough"},
        {"op": "removeFinding", "findingId": "f1"},
        {"op": "addFinding", "finding": {"id": "f2", "persona": "market", "text": "t",
                                         "grounding": {"kind": "cited", "sourceIds": [3]}}},
        {"op": "addFinding", "finding": {"id": "f3", "persona": "market", "text": "t",
                                         "grounding": {"kind": "estimate", "method": " "}}},
        {"op": "addFinding", "finding": {"id": "f4", "persona": "market", "text": "t",
                                         "grounding": {"kind": "graph", "nodeIds": []}}},
        {"op": "setScore", "dimension": "market", "score": 5, "manual": True},
    ]}
    own = evals.ownership_violations(owners, {"f1": "intel"}, patch)
    assert len(own) == 3
    grounding = evals.grounding_violations({1}, patch)
    assert len(grounding) == 4  # f2 unknown id, f3 no method, f4 no nodes, manual score
    ok = {"ops": [{"op": "addSource", "source": {"id": 3}}, patch["ops"][3]]}
    assert evals.grounding_violations(set(), ok) == []


def test_identity_guard_catches_terms():
    patches = [{"ops": [{"op": "addFinding", "finding": {"text": "Strong usage of the product."}}]}]
    assert evals.identity_violations(patches, [], "fine") == []
    bad = evals.identity_violations(patches, [{"question": "What is your age?"}], "family plans")
    assert len(bad) == 2


def _score_patch(author: str, **op) -> dict:
    return {"author": {"kind": "persona", "id": author}, "ops": [op]}


@pytest.mark.parametrize("kind", ["setScore", "adjustScore"])
def test_builder_guard_flags_non_founder_rationales_only(kind):
    op = {"op": kind, "dimension": "gtm", "rationale": "The founder lacks a channel into offices."}
    assert evals.builder_violations([_score_patch("bizdev", **op)]) == [
        f"builder mention 'The founder lacks' in bizdev's {kind} rationale on gtm"
    ]
    assert evals.builder_violations([_score_patch("founder", **op)]) == []


def test_builder_guard_ignores_missing_rationales_and_other_ops():
    text = "The builder profile has no sales capability."
    patches = [
        _score_patch("bizdev", op="adjustScore", dimension="gtm", delta=1),
        _score_patch("bizdev", op="setScore", dimension="gtm", score=5, wouldChange=text),
        _score_patch("tech", op="addFinding", finding={"id": "f-tech-a", "text": text}),
        _score_patch("tech", op="setAssumption", id="a1", text=text, rationale=text),
    ]
    assert evals.builder_violations(patches) == []


def test_builder_mention_in_a_non_founder_rationale_fails_the_case(evals_copy):
    def mention(data):
        for case in data["cases"]:
            for step in case["steps"]:
                for call in step.get("tool_calls", []):
                    for op in call.get("input", {}).get("ops", []):
                        if op.get("op") == "setScore" and "rationale" in op:
                            op["rationale"] += " The builder profile shows no sales."

    _edit(evals_copy / "market.yaml", mention)
    card = asyncio.run(evals.run_offline(evals.load_all_files(evals_copy, ["market"])))
    failures = [f for o in card.outcomes for f in o.failures]
    assert any("builder mention 'builder profile' in market's setScore rationale" in f for f in failures)


def test_scripted_unowned_op_that_slips_through_is_flagged(monkeypatch):
    """If the tool layer ever stopped enforcing ownership, the eval invariants still fail the case."""
    from mye_agents.tools import builtin

    monkeypatch.setattr(builtin, "_enforce_ownership", lambda ctx, patch: patch)
    card = asyncio.run(evals.run_offline(evals.load_all_files(evals.evals_dir(), ["market"])))
    bad = [o for o in card.outcomes if not o.passed]
    assert bad
    assert any("ownership" in f for o in bad for f in o.failures)


# ---------- live mode ----------
def test_live_skipped_without_key(monkeypatch, capsys):
    monkeypatch.delenv("MYE_SMOKE_KEY", raising=False)
    assert evals.main(["--live"]) == 0
    assert "skipped" in capsys.readouterr().out


def test_live_router_uses_smoke_key_only_when_no_provider(monkeypatch):
    for k in ("ANTHROPIC_API_KEY", "OPENAI_API_KEY", "MYE_LLM_API_KEY", "MYE_LLM_BASE_URL"):
        monkeypatch.delenv(k, raising=False)
    assert evals.live_router({}) is None
    r = evals.live_router({"MYE_SMOKE_KEY": "sk-ant-test-0000000000000000"})
    assert r is not None and r.candidates("fast")[0][0].id == "anthropic"
    r = evals.live_router({"MYE_SMOKE_KEY": "sk-test-0000000000000000"})
    assert r is not None and r.candidates("fast")[0][0].id == "openai"


def _fake_live_router(scripts):
    return evals._build_router(lambda c: FakeProvider(scripts))


def test_live_scorecard_per_provider_model_and_quality_does_not_fail():
    files = evals.load_all_files(evals.evals_dir(), ["market", "intake"])
    # A "model" that only answers with text: no patches, no tools -> structurally fine, never an error.
    router = _fake_live_router({"market": [{"text": "nothing to add"}], "intake": [{"text": "nothing"}]})
    cards = asyncio.run(evals.run_live(files, router, None))
    assert [c.group for c in cards] == ["fake/fake-model"]
    card = cards[0]
    assert card.ok and len(card.outcomes) == 2 and card.to_dict()["provider"] == "fake/fake-model"
    assert "sk-" not in card.render()


def test_live_structural_violation_reported_but_runtime_error_fails():
    files = evals.load_all_files(evals.evals_dir(), ["intake"])
    # identity term in a finding: a quality problem, listed in failures but the run is still ok
    script = {"intake": [{"tool_calls": [{"name": "propose_patch", "input": {"reason": "framing", "ops": [
        {"op": "addFinding", "finding": {"text": "The founder's religion matters here.",
                                         "grounding": {"kind": "estimate", "method": "framing"}}}]}}]},
                         {"text": "done"}]}
    card = asyncio.run(evals.run_live(files, _fake_live_router(script), None))[0]
    assert card.ok and not card.outcomes[0].passed and card.outcomes[0].failures

    class Broken:
        def candidates(self, tier):
            return [(type("C", (), {"id": "x"})(), "m")]

        async def stream(self, *a, **k):
            raise RuntimeError("network down")
            yield

    card = asyncio.run(evals.run_live(files, Broken(), None))[0]
    assert not card.ok and card.outcomes[0].errors


def test_live_main_exit_codes(monkeypatch, capsys):
    monkeypatch.setenv("MYE_SMOKE_KEY", "sk-test-0000000000000000")
    router = _fake_live_router({"intake": [{"text": "nothing"}]})
    monkeypatch.setattr(evals, "live_router", lambda env: router)
    assert evals.main(["--live", "--persona", "intake", "--json"]) == 0
    out = capsys.readouterr().out
    assert "sk-test" not in out and json.loads(out)[0]["mode"] == "live"
    monkeypatch.setattr(evals, "live_router", lambda env: None)
    assert evals.main(["--live", "--persona", "intake"]) == 2
