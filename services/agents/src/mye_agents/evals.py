"""`mye-evals`: persona eval runner.

Offline (default): every case in `evals/<persona>.yaml` runs through the real AgentLoop, tool registry and
router with a scripted model (`FakeProvider`) and fake tool backends. A case scripts the model turns; the
runner then checks (a) invariants that hold for every case: allowed tools only, tool budget, owned
dimensions, grounding of accepted patches; (b) the case's `expect` block.

Live (`--live`, only with MYE_SMOKE_KEY): runs the cases flagged `live: true` with the real prompts and the
configured provider. Structural invariants are reported per provider/model; model quality never changes the
exit code, only runtime errors do. Keys are never printed.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import sys
from collections import Counter
from collections.abc import Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml
from mye_kit.events import LocalBus
from mye_kit.redact import redact
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

from . import SERVICE_ROOT
from .agent import AgentInputs, AgentLoop, AgentResult
from .fakes import FakeFetcher, FakeGraph, FakeProvider, FakeReports, FakeSearch, fake_engine
from .llm.config import ProviderConfig
from .personas import Persona, PersonaError, load_all
from .skeleton import build_skeleton
from .tools.registry import ToolContext
from .tools.score_rules import builder_mention

MIN_CASES, MAX_CASES = 3, 8
_DEFAULT_SCENARIO = {"market": "PL", "funding": "bootstrapped"}
_DEFAULT_IDEA = "A subscription service that delivers reusable lunch containers to small offices."


class EvalFileError(ValueError):
    """A malformed eval file: the message names the file, case and field."""


# ---------- file schema ----------
class _M(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ScriptedCall(_M):
    name: str
    input: dict[str, Any] = Field(default_factory=dict)


class Step(_M):
    text: str = ""
    tool_calls: list[ScriptedCall] = Field(default_factory=list)

    @model_validator(mode="after")
    def _nonempty(self) -> Step:
        if not self.text and not self.tool_calls:
            raise ValueError("a step needs text or tool_calls")
        return self


class Expect(_M):
    ok: bool = True
    tool_calls: int | None = None  # executed calls (the loop's counter, refused ones included)
    tools_ok: list[str] | None = None  # successful calls, in call order
    tools_refused: list[str] = Field(default_factory=list)  # calls that came back as errors, in call order
    patches: int | None = None  # accepted patches
    ops_include: list[str] = Field(default_factory=list)
    ops_exclude: list[str] = Field(default_factory=list)
    findings: int | None = None  # accepted addFinding ops
    grounding_kinds: list[str] | None = None  # exact set of grounding kinds on accepted findings
    dimensions: list[str] | None = None  # exact set of dimensions touched by accepted ops
    questions: int | None = None
    # final integer score per dimension from accepted setScore ops (a later op for a dimension wins)
    scores: dict[str, int] | None = None
    findings_contain: list[str] = Field(default_factory=list)  # in accepted findings' text (any)
    would_change_contains: list[str] = Field(default_factory=list)  # in a score op's wouldChange (any)
    dossier_excludes: list[str] = Field(default_factory=list)  # substrings the dossier must lack
    dossier_contains: list[str] = Field(default_factory=list)
    # invariant violations the runner must raise for this case (e.g. an identity term that the tool layer
    # accepts but the eval flags). Every violation must match a flag and every flag a violation.
    flags: list[str] = Field(default_factory=list)


class Case(_M):
    id: str
    description: str
    idea: str = _DEFAULT_IDEA
    scenario: dict[str, str] = Field(default_factory=lambda: dict(_DEFAULT_SCENARIO))
    report: dict[str, Any] = Field(default_factory=dict)  # overrides: findings, sources, assumptions
    dossiers: dict[str, str] = Field(default_factory=dict)
    pages: dict[str, dict[str, str]] = Field(default_factory=dict)  # url -> {title, text}
    search: dict[str, list[dict[str, str]]] = Field(default_factory=dict)  # query substring -> results
    graph_context: dict[str, Any] = Field(default_factory=dict)
    graph: dict[str, Any] | None = None
    engine: dict[str, Any] = Field(default_factory=dict)  # engine op -> canned output
    steps: list[Step]
    expect: Expect = Field(default_factory=Expect)
    live: bool = False  # part of the --live subset


class EvalFile(_M):
    persona: str
    cases: list[Case]

    @model_validator(mode="after")
    def _shape(self) -> EvalFile:
        if not MIN_CASES <= len(self.cases) <= MAX_CASES:
            raise ValueError(f"needs {MIN_CASES}-{MAX_CASES} cases, has {len(self.cases)}")
        ids = [c.id for c in self.cases]
        if dup := sorted({i for i in ids if ids.count(i) > 1}):
            raise ValueError(f"duplicate case ids: {dup}")
        return self


def evals_dir() -> Path:
    return Path(os.environ.get("MYE_EVALS_DIR", SERVICE_ROOT / "evals"))


def _loc(err: dict[str, Any], cases: list[Any]) -> str:
    parts: list[str] = []
    for p in err["loc"]:
        if p == "cases":
            parts.append("cases")
        elif isinstance(p, int) and parts and parts[-1] == "cases" and p < len(cases):
            cid = cases[p].get("id") if isinstance(cases[p], dict) else None
            parts[-1] = f"cases[{p}]" + (f" ({cid})" if cid else "")
        else:
            parts.append(str(p))
    return ".".join(parts) or "(file)"


def load_file(path: Path) -> EvalFile:
    try:
        raw = yaml.safe_load(path.read_text())
    except yaml.YAMLError as e:
        mark = getattr(e, "problem_mark", None)
        where = f" at line {mark.line + 1}" if mark is not None else ""
        why = getattr(e, "problem", None) or "syntax error"
        raise EvalFileError(f"{path.name}: invalid YAML{where}: {why}") from None
    if not isinstance(raw, dict):
        raise EvalFileError(f"{path.name}: top level must be a mapping with `persona` and `cases`")
    try:
        ef = EvalFile.model_validate(raw)
    except ValidationError as e:
        cases = raw.get("cases") if isinstance(raw.get("cases"), list) else []
        lines = [f"{_loc(x, cases)}: {x['msg']}" for x in e.errors()[:5]]
        raise EvalFileError(f"{path.name}: " + "; ".join(lines)) from None
    if ef.persona != path.stem:
        raise EvalFileError(f"{path.name}: persona {ef.persona!r} must match the file name")
    return ef


def load_all_files(root: Path, only: Sequence[str] | None = None) -> list[EvalFile]:
    personas = load_all()
    files: list[EvalFile] = []
    wanted = set(only or [])
    if unknown := sorted(wanted - set(personas)):
        raise EvalFileError(f"unknown persona(s): {', '.join(unknown)}")
    for pid in sorted(wanted or personas):
        path = root / f"{pid}.yaml"
        if not path.is_file():
            raise EvalFileError(f"{pid}: missing eval file {path.name}")
        declared = personas[pid].spec.evals
        if declared and declared != path.name:
            raise EvalFileError(f"{path.name}: persona spec declares evals: {declared}")
        files.append(load_file(path))
    if not wanted:
        stray = sorted(p.name for p in root.glob("*.yaml") if p.stem not in personas)
        if stray:
            raise EvalFileError(f"eval file(s) for unknown persona: {', '.join(stray)}")
    return files


# ---------- rules (Python mirror of services/api grounding.ts and ownership.ts) ----------
def grounding_violations(known_sources: set[int], patch: dict[str, Any]) -> list[str]:
    ids = set(known_sources)
    ops = patch.get("ops", [])
    ids |= {o["source"]["id"] for o in ops if o.get("op") == "addSource"}
    out: list[str] = []
    for o in ops:
        if o.get("op") != "addFinding":
            continue
        f = o["finding"]
        g = f.get("grounding") or {}
        kind = g.get("kind")
        if kind == "cited":
            sids = g.get("sourceIds", [])
            if not sids or any(i not in ids for i in sids):
                out.append(f"{f['id']}: cites no sources or unknown ones")
        elif kind == "graph":
            if not g.get("nodeIds"):
                out.append(f"{f['id']}: graph grounding without node ids")
        elif kind == "estimate":
            if len(str(g.get("method", "")).strip()) < 3:
                out.append(f"{f['id']}: estimate without a method")
        else:
            out.append(f"{f['id']}: no grounding")
    if any(o.get("op") == "setScore" and o.get("manual") for o in ops):
        out.append("personas cannot set manual scores")
    return out


def ownership_violations(
    owners: dict[str, str], findings: dict[str, str], patch: dict[str, Any]
) -> list[str]:
    who = patch["author"]["id"]
    out: list[str] = []

    def dim(op: str, key: str) -> None:
        if owners.get(key) != who:
            out.append(f"{op}: dimension {key} is owned by {owners.get(key)}, not {who}")

    for o in patch.get("ops", []):
        kind = o["op"]
        if kind in ("setScore", "adjustScore"):
            dim(kind, o["dimension"])
        elif kind == "addFinding":
            if o["finding"]["persona"] != who:
                out.append(f"addFinding {o['finding']['id']}: persona is not {who}")
            if "dimension" in o["finding"]:
                dim("addFinding", o["finding"]["dimension"])
        elif kind == "removeFinding":
            if findings.get(o["findingId"], who) != who:
                out.append(f"removeFinding {o['findingId']}: not written by {who}")
        elif kind == "setThesis" and who != "intake":
            out.append("setThesis: only intake")
        elif kind == "setAssumption" and "text" in o and who != "intake":
            out.append("setAssumption text: only intake")
        elif kind == "setScenario":
            out.append("setScenario: never a persona")
        elif kind == "setFitRequirements" and who != "intake":
            out.append("setFitRequirements: only intake")
    return out


_IDENTITY = re.compile(
    r"\b(nationality|nationalities|citizenship|ethnicity|race|religion|religious|health|disability|"
    r"family|married|marital|pregnan\w*|gender|age|aged|years old|appearance)\b", re.I)


def identity_violations(
    patches: list[dict[str, Any]], questions: list[dict[str, Any]], dossier: str
) -> list[str]:
    """Bias guard: no identity attributes in anything a persona wrote."""
    texts: list[tuple[str, str]] = [("dossier", dossier)]
    for p in patches:
        for o in p["ops"]:
            if o["op"] == "addFinding":
                texts.append(("finding", o["finding"]["text"]))
            elif o["op"] == "setAssumption":
                texts.append(("assumption", o.get("text", "")))
            elif o["op"] == "setThesis":
                texts.append(("thesis", o["thesis"]))
            elif o["op"] == "setFitRequirements":
                texts += [("requirement", r["reason"]) for r in o["requirements"]]
            elif o["op"] in ("setScore", "adjustScore"):
                texts += [("evidence", o.get("evidence", "")), ("rationale", o.get("rationale", "")),
                          ("wouldChange", o.get("wouldChange", ""))]
    for q in questions:
        texts += [("question", str(q.get(k, ""))) for k in ("question", "why", "dimension")]
        texts += [("question rubric", str(r)) for r in q.get("rubric", [])]
    return [f"identity term {m.group(0)!r} in {where}" for where, t in texts if (m := _IDENTITY.search(t))]


def builder_violations(patches: list[dict[str, Any]]) -> list[str]:
    """Only `founder` may talk about the builder in a score rationale."""
    out: list[str] = []
    for p in patches:
        who = p["author"]["id"]
        if who == "founder":
            continue
        for o in p["ops"]:
            if o["op"] in ("setScore", "adjustScore") and (hit := builder_mention(o.get("rationale") or "")):
                out.append(f"builder mention {hit!r} in {who}'s {o['op']} rationale on {o['dimension']}")
    return out


# ---------- running one case ----------
@dataclass
class Outcome:
    persona: str
    case: str
    failures: list[str] = field(default_factory=list)  # expectation / invariant failures
    errors: list[str] = field(default_factory=list)  # runtime errors (live: the only exit-code driver)
    stats: dict[str, Any] = field(default_factory=dict)

    @property
    def passed(self) -> bool:
        return not self.failures and not self.errors


def _report_for(case: Case) -> dict[str, Any]:
    report = build_skeleton("eval-idea", case.idea, dict(case.scenario))
    # as the API stores version 1: scoring model 2, every dimension unassessed
    report["scoringModel"] = 2
    for d in report["dimensions"]:
        d["assessed"] = False
    report.update(case.report)
    return report


def _build_router(provider_factory: Any) -> Any:
    from .router import Router

    cfg = ProviderConfig(
        id="fake",
        protocol="openai",
        base_url="http://fake",
        api_key=None,
        models={"fast": "fake-model", "standard": "fake-model", "deep": "fake-model"},
    )
    return Router([cfg], routing={"budget": {"dailyTokensPerUser": 0}, "tiers": {}}, factory=provider_factory)


def _script(case: Case) -> list[dict[str, Any]]:
    return [
        {"text": s.text, "tool_calls": [{"name": c.name, "input": c.input} for c in s.tool_calls]}
        for s in case.steps
    ]


def _tool_outcomes(bus: LocalBus) -> list[tuple[str, bool]]:
    names: dict[str, str] = {}
    order: list[str] = []
    ok: dict[str, bool] = {}
    for e in bus.events:
        if e["type"] == "tool.call":
            names[e["callId"]] = e["tool"]
            order.append(e["callId"])
        elif e["type"] == "tool.result":
            ok[e["callId"]] = bool(e["ok"])
    return [(names[c], ok.get(c, False)) for c in order]


def _check(
    persona: Persona,
    case: Case,
    report: dict[str, Any],
    result: AgentResult,
    calls: list[tuple[str, bool]],
    *,
    with_expect: bool,
) -> list[str]:
    spec = persona.spec
    fails: list[str] = []
    # invariants: tool discipline
    for name, ok in calls:
        if ok and name not in spec.tools:
            fails.append(f"tool {name} succeeded but is not allowed for {spec.id}")
    if result.tool_calls > spec.max_tool_calls:
        fails.append(f"tool budget exceeded: {result.tool_calls} > {spec.max_tool_calls}")
    # invariants: accepted patches obey ownership and grounding
    owners = {d["key"]: d["owner"] for d in report["dimensions"]}
    authors = {f["id"]: f.get("persona", "") for f in report.get("findings", [])}
    known = {s["id"] for s in report.get("sources", [])}
    patches = [p.dump() for p in result.patches]
    fails += identity_violations(patches, result.questions, result.dossier)
    fails += builder_violations(patches)
    for p in patches:
        if p["author"]["id"] != spec.id:
            fails.append(f"patch authored by {p['author']['id']}, expected {spec.id}")
        fails += [f"ownership: {v}" for v in ownership_violations(owners, authors, p)]
        fails += [f"grounding: {v}" for v in grounding_violations(known, p)]
    if not with_expect:
        return fails
    ex = case.expect
    flagged, fails = fails, []
    fails += [f"unexpected violation: {v}" for v in flagged if not any(f in v for f in ex.flags)]
    fails += [f"expected flag not raised: {f!r}" for f in ex.flags if not any(f in v for v in flagged)]
    ops = [o for p in patches for o in p["ops"]]
    kinds = Counter(o["op"] for o in ops)
    refused = [n for n, ok in calls if not ok]
    if result.ok != ex.ok:
        fails.append(f"ok is {result.ok}, expected {ex.ok}" + (f" ({result.error})" if result.error else ""))
    if ex.tool_calls is not None and result.tool_calls != ex.tool_calls:
        fails.append(f"tool_calls is {result.tool_calls}, expected {ex.tool_calls}")
    if ex.tools_ok is not None and [n for n, ok in calls if ok] != ex.tools_ok:
        fails.append(f"successful tools {[n for n, ok in calls if ok]}, expected {ex.tools_ok}")
    if refused != ex.tools_refused:
        fails.append(f"refused tools {refused}, expected {ex.tools_refused}")
    if ex.patches is not None and len(patches) != ex.patches:
        fails.append(f"{len(patches)} accepted patches, expected {ex.patches}")
    fails += [f"missing op {k}" for k in ex.ops_include if kinds[k] == 0]
    fails += [f"forbidden op {k} was accepted" for k in ex.ops_exclude if kinds[k] > 0]
    findings = [o["finding"] for o in ops if o["op"] == "addFinding"]
    if ex.findings is not None and len(findings) != ex.findings:
        fails.append(f"{len(findings)} findings, expected {ex.findings}")
    if ex.grounding_kinds is not None:
        got = sorted({f["grounding"]["kind"] for f in findings})
        if got != sorted(ex.grounding_kinds):
            fails.append(f"grounding kinds {got}, expected {sorted(ex.grounding_kinds)}")
    if ex.dimensions is not None:
        got = sorted(
            {o["dimension"] for o in ops if o["op"] in ("setScore", "adjustScore")}
            | {
                o["finding"]["dimension"]
                for o in ops
                if o["op"] == "addFinding" and "dimension" in o["finding"]
            }
        )
        if got != sorted(ex.dimensions):
            fails.append(f"dimensions touched {got}, expected {sorted(ex.dimensions)}")
    if ex.scores is not None:
        got_scores: dict[str, int] = {}
        for o in ops:
            if o["op"] == "setScore":
                got_scores[o["dimension"]] = int(o["score"])
        if got_scores != ex.scores:
            fails.append(f"scores {got_scores}, expected {ex.scores}")
    ftext = " ".join(f["text"] for f in findings).lower()
    fails += [f"no finding mentions {s!r}" for s in ex.findings_contain if s.lower() not in ftext]
    score_ops = [o for o in ops if o["op"] in ("setScore", "adjustScore")]
    wc = " ".join(str(o.get("wouldChange", "")) for o in score_ops).lower()
    fails += [f"wouldChange lacks {s!r}" for s in ex.would_change_contains if s.lower() not in wc]
    if ex.questions is not None and len(result.questions) != ex.questions:
        fails.append(f"{len(result.questions)} questions, expected {ex.questions}")
    fails += [f"dossier lacks {s!r}" for s in ex.dossier_contains if s not in result.dossier]
    fails += [f"dossier contains {s!r}" for s in ex.dossier_excludes if s.lower() in result.dossier.lower()]
    return fails


def _context(
    persona: Persona,
    case: Case,
    report: dict[str, Any],
    bus: LocalBus,
    engine: Any,
) -> tuple[ToolContext, AgentInputs]:
    from mye_kit.engine import EngineClient, LocalTransport

    eng = engine if engine is not None else EngineClient(LocalTransport(fake_engine(case.engine)))
    ctx = ToolContext(
        run_id="eval-run",
        idea_id="eval-idea",
        user_id="u_example",
        persona_id=persona.id,
        base_version=int(report["version"]),
        publisher=bus,
        engine=eng,
        search=FakeSearch(case.search),
        fetcher=FakeFetcher(case.pages),
        reports=FakeReports(report),
        graph=FakeGraph(case.graph_context, case.graph),
        owns=tuple(persona.spec.owns),
    )
    inputs = AgentInputs(
        run_id="eval-run",
        idea_id="eval-idea",
        user_id="u_example",
        raw_idea=case.idea,
        scenario=dict(case.scenario),
        base_version=int(report["version"]),
        dossiers=dict(case.dossiers),
    )
    return ctx, inputs


async def run_case(persona: Persona, case: Case) -> Outcome:
    """Offline: scripted model, real loop, real tools, fake backends."""
    out = Outcome(persona.id, case.id)
    report = _report_for(case)
    bus = LocalBus()
    prov = FakeProvider({persona.id: _script(case)})
    ctx, inputs = _context(persona, case, report, bus, None)
    try:
        loop = AgentLoop(_build_router(lambda c: prov), bus, strict_filing=False)
        result = await loop.run(persona, inputs, ctx)
    except Exception as e:  # runtime failure of the harness itself
        out.failures.append(f"runtime error: {type(e).__name__}: {redact(str(e))[:200]}")
        return out
    out.failures = _check(persona, case, report, result, _tool_outcomes(bus), with_expect=True)
    out.stats = _stats(result)
    return out


def _stats(result: AgentResult) -> dict[str, Any]:
    ops = [o for p in result.patches for o in p.dump()["ops"]]
    return {
        "tool_calls": result.tool_calls,
        "patches": len(result.patches),
        "findings": sum(1 for o in ops if o["op"] == "addFinding"),
        "questions": len(result.questions),
        "tokens_in": result.usage.input_tokens,
        "tokens_out": result.usage.output_tokens,
    }


async def run_case_live(persona: Persona, case: Case, router: Any, engine: Any) -> Outcome:
    out = Outcome(persona.id, case.id)
    report = _report_for(case)
    bus = LocalBus()
    ctx, inputs = _context(persona, case, report, bus, engine)
    try:
        result = await AgentLoop(router, bus, deadline_s=300.0, strict_filing=False).run(persona, inputs, ctx)
    except Exception as e:
        out.errors.append(f"{type(e).__name__}: {redact(str(e))[:200]}")
        return out
    if result.error:
        out.errors.append(redact(result.error)[:200])
    # model quality: invariants only (the scripted expectations do not apply to a real model)
    out.failures = _check(persona, case, report, result, _tool_outcomes(bus), with_expect=False)
    out.stats = _stats(result)
    return out


# ---------- scorecards ----------
@dataclass
class Scorecard:
    mode: str
    outcomes: list[Outcome] = field(default_factory=list)
    group: str = ""  # live: provider/model

    def by_persona(self) -> dict[str, list[Outcome]]:
        out: dict[str, list[Outcome]] = {}
        for o in self.outcomes:
            out.setdefault(o.persona, []).append(o)
        return out

    @property
    def ok(self) -> bool:
        if self.mode == "offline":
            return all(o.passed for o in self.outcomes)
        return not any(o.errors for o in self.outcomes)

    def to_dict(self) -> dict[str, Any]:
        personas = {}
        for pid, outs in self.by_persona().items():
            personas[pid] = {
                "passed": sum(o.passed for o in outs),
                "total": len(outs),
                "failures": [
                    {"case": o.case, "reasons": o.errors + o.failures} for o in outs if not o.passed
                ],
            }
        d: dict[str, Any] = {
            "mode": self.mode,
            "ok": self.ok,
            "passed": sum(o.passed for o in self.outcomes),
            "total": len(self.outcomes),
            "personas": personas,
        }
        if self.group:
            d["provider"] = self.group
        return d

    def render(self) -> str:
        title = f"mye-evals {self.mode}" + (f" [{self.group}]" if self.group else "")
        lines = [title, ""]
        for pid, outs in self.by_persona().items():
            n = sum(o.passed for o in outs)
            lines.append(f"{'ok  ' if n == len(outs) else 'FAIL'} {pid:<11} {n}/{len(outs)}")
            for o in outs:
                for r in o.errors:
                    lines.append(f"       - {o.case}: runtime error: {r}")
                for r in o.failures:
                    lines.append(f"       - {o.case}: {r}")
        total = sum(o.passed for o in self.outcomes)
        lines += ["", f"{total}/{len(self.outcomes)} cases passed"]
        return "\n".join(lines)


async def run_offline(files: list[EvalFile]) -> Scorecard:
    personas = load_all()
    card = Scorecard("offline")
    for f in files:
        for case in f.cases:
            card.outcomes.append(await run_case(personas[f.persona], case))
    return card


def live_router(env: dict[str, str]) -> Any | None:
    """A router from the environment. MYE_SMOKE_KEY fills in a provider key only when none is configured."""
    from .router import Router

    env = dict(env)
    smoke = env.get("MYE_SMOKE_KEY", "").strip()
    if smoke and not any(env.get(k) for k in ("ANTHROPIC_API_KEY", "OPENAI_API_KEY", "MYE_LLM_API_KEY")):
        env["ANTHROPIC_API_KEY" if smoke.startswith("sk-ant-") else "OPENAI_API_KEY"] = smoke
    router = Router.from_env(env)
    return router if router.candidates("standard") else None


async def run_live(files: list[EvalFile], router: Any, engine: Any) -> list[Scorecard]:
    personas = load_all()
    cards: dict[str, Scorecard] = {}
    for f in files:
        persona = personas[f.persona]
        cands = router.candidates(persona.spec.tier)
        label = f"{cands[0][0].id}/{cands[0][1]}" if cands else "none"
        card = cards.setdefault(label, Scorecard("live", group=label))
        for case in (c for c in f.cases if c.live):
            card.outcomes.append(await run_case_live(persona, case, router, engine))
    return list(cards.values())


# ---------- CLI ----------
def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="mye-evals", description="Run persona evals.")
    mode = p.add_mutually_exclusive_group()
    mode.add_argument("--offline", action="store_true", help="scripted model, no network (default)")
    mode.add_argument("--live", action="store_true", help="real provider; needs MYE_SMOKE_KEY")
    p.add_argument("--persona", action="append", metavar="ID", help="only this persona (repeatable)")
    p.add_argument("--json", action="store_true", help="machine-readable scorecard")
    p.add_argument(
        "--evals-dir", default=None, metavar="DIR", help="eval files (default: services/agents/evals)"
    )
    return p


def _err(msg: str) -> None:
    print(f"mye-evals: {redact(msg)}", file=sys.stderr)


def _emit(cards: list[Scorecard], as_json: bool) -> None:
    if as_json:
        data = [c.to_dict() for c in cards]
        print(json.dumps(data[0] if len(data) == 1 and cards[0].mode == "offline" else data, indent=2))
    else:
        print("\n\n".join(c.render() for c in cards))


def main(argv: Sequence[str] | None = None) -> int:
    try:
        a = build_parser().parse_args(argv)
    except SystemExit as e:
        return int(e.code) if isinstance(e.code, int) else 2
    root = Path(a.evals_dir) if a.evals_dir else evals_dir()
    try:
        files = load_all_files(root, a.persona)
    except (EvalFileError, PersonaError) as e:
        _err(str(e))
        return 2
    if not a.live:
        card = asyncio.run(run_offline(files))
        _emit([card], a.json)
        return 0 if card.ok else 1
    if not os.environ.get("MYE_SMOKE_KEY", "").strip():
        msg = "live evals skipped: set MYE_SMOKE_KEY to run them"
        print(json.dumps({"mode": "live", "skipped": msg}) if a.json else msg)
        return 0
    router = live_router(dict(os.environ))
    if router is None:
        _err("no provider configured for live evals")
        return 2

    async def go() -> list[Scorecard]:
        from .llm.http import aclose_shared

        try:
            from mye_kit.engine import default_engine

            return await run_live(files, router, default_engine())
        finally:
            await aclose_shared()

    cards = asyncio.run(go())
    _emit(cards, a.json)
    return 0 if all(c.ok for c in cards) else 1


if __name__ == "__main__":
    raise SystemExit(main())
