"""Offline doubles for local dev, tests and evals. No network."""

from __future__ import annotations

import asyncio
import json
import re
from collections.abc import AsyncIterator
from typing import Any

from .llm.types import (
    ChatRequest,
    ChatResponse,
    Done,
    StreamEvent,
    TextBlock,
    TextDelta,
    ToolCall,
    ToolCallReady,
    ToolResult,
    Usage,
)
from .personas import load_all
from .rescore import FIRST_LINE as RESCORE_FIRST_LINE

Step = dict[str, Any]


CITED = "$cited"  # in a scripted tool input: replaced by the source ids `cite` returned earlier in the run


def _cited_ids(req: ChatRequest) -> list[int]:
    """Source ids returned by successful `cite` calls in this conversation, in call order."""
    names = {b.id: b.name for m in req.messages for b in m.content if isinstance(b, ToolCall)}
    out: list[int] = []
    for m in req.messages:
        for b in m.content:
            if isinstance(b, ToolResult) and not b.is_error and names.get(b.call_id) == "cite":
                try:
                    out.append(int(json.loads(b.content)["sourceId"]))
                except (ValueError, KeyError, TypeError):
                    continue
    return out


def _resolve(value: Any, cited: list[int]) -> Any:
    if value == CITED:
        return list(cited)
    if isinstance(value, dict):
        return {k: _resolve(v, cited) for k, v in value.items()}
    if isinstance(value, list):
        return [_resolve(v, cited) for v in value]
    return value


def rescore_step(req: ChatRequest, idx: int) -> Step:
    """Deterministic re-score script (rescore.py): read the report, then `adjustScore` +1 citing the finding
    the answer added; `Unchanged` when the score is already 10 or the answers added no finding.
    Keyed on the instruction's first line; tools/mock-llm.mjs mirrors it."""
    from .rescore import LABEL_ANSWER_FINDINGS, LABEL_DIMENSION, LABEL_SCORE

    text = "\n".join(b.text for m in req.messages if m.role == "user" for b in m.content
                     if isinstance(b, TextBlock))
    dim = re.search(rf"^{re.escape(LABEL_DIMENSION)}([a-z_]+)", text, re.M)
    score = re.search(rf"^{re.escape(LABEL_SCORE)}(\d+(?:\.\d+)?)", text, re.M)
    ids = re.search(rf"^{re.escape(LABEL_ANSWER_FINDINGS)}(.*)$", text, re.M)
    found = re.findall(r"[A-Za-z0-9_.:-]+", ids.group(1)) if ids and "(none)" not in ids.group(1) else []
    if idx == 0:
        return {"tool_calls": [{"name": "report_read", "input": {"section": "dimensions"}}]}
    if idx == 1:
        if dim is None or score is None or not found or float(score.group(1)) >= 10:
            return {"text": "Unchanged: the answer does not move this score offline."}
        key = dim.group(1)
        return {"tool_calls": [{"name": "propose_patch", "input": {
            "reason": f"Founder answer on {key}",
            "ops": [{"op": "adjustScore", "dimension": key, "delta": 1,
                     "rationale": f"Synthetic offline rationale: the answer supports a point more on {key}.",
                     "evidenceIds": found[:1],
                     "wouldChange": f"A cited source on {key} would raise confidence in this example."}]}}]}
    return {"text": "Re-score summary: offline fake run."}


class FakeProvider:
    """Provider-neutral scripted model. Stateless: the step is the count of assistant messages so far."""

    def __init__(self, scripts: dict[str, list[Step]] | None = None, default: list[Step] | None = None, *,
                 id: str = "fake", latency_s: float = 0.0, chunk_chars: int = 40,
                 rescore_script: bool = True) -> None:
        self.id = id
        self.rescore_script = rescore_script  # False: a re-score run follows `scripts` like any other
        self.scripts = scripts or {}
        self.default = default or [{"text": "ok"}]
        self.latency_s = latency_s
        self.chunk_chars = max(1, chunk_chars)
        self.requests: list[ChatRequest] = []

    async def stream(self, req: ChatRequest, model: str) -> AsyncIterator[StreamEvent]:
        self.requests.append(req)
        persona = req.tags.get("persona", "")
        script = self.scripts.get(persona) or self.default
        idx = sum(1 for m in req.messages if m.role == "assistant")
        if self.rescore_script and RESCORE_FIRST_LINE in req.system.splitlines():
            step = rescore_step(req, idx)
        else:
            idx = min(idx, len(script) - 1)
            step = script[idx]
        if self.latency_s:
            await asyncio.sleep(self.latency_s)
        text = step.get("text", "")
        for k in range(0, len(text), self.chunk_chars):
            yield TextDelta(text[k:k + self.chunk_chars])
        cited = _cited_ids(req)
        calls = [ToolCall(f"fake_{persona}_{idx}_{n}", c["name"], _resolve(dict(c.get("input", {})), cited))
                 for n, c in enumerate(step.get("tool_calls", []))]
        for call in calls:
            yield ToolCallReady(call)
        content: list[TextBlock | ToolCall] = ([TextBlock(text)] if text else []) + calls
        yield Done(ChatResponse(content, "tool_use" if calls else "end_turn",
                                Usage(input_tokens=100, output_tokens=50), model))

    async def list_models(self) -> list[str]:
        return ["fake-model"]


def offline_score(dimension: str, evidence_ids: list[str], score: int = 7) -> dict[str, Any]:
    """A `setScore` op in the scoring-model-2 form: integer, rationale, evidenceIds, wouldChange."""
    return {"op": "setScore", "dimension": dimension, "score": score,
            "rationale": f"Synthetic offline rationale: the {dimension} band criteria are met here.",
            "evidenceIds": list(evidence_ids),
            "wouldChange": f"A cited source on {dimension} would raise confidence in this example."}


OFFLINE_SOURCES = 3  # distinct sources each owner cites: the engine's threshold for high confidence


def _offline_url(token: str, n: int) -> str:
    return f"https://example.test/{token}/{n}"


def _offline_quote(token: str, n: int) -> str:
    return f"Synthetic offline page {n} for {token}."


class OfflineSearch:
    """Search that answers any query with three made-up results for the persona named by its first word."""

    async def search(self, query: str, max_results: int) -> list[dict[str, str]]:
        token = (query.split() or ["idea"])[0].lower()
        token = "".join(c for c in token if c.isalnum()) or "idea"
        return [{"title": f"Offline result {n} for {token}", "url": _offline_url(token, n),
                 "snippet": "Made-up offline result."} for n in range(1, OFFLINE_SOURCES + 1)][:max_results]


class OfflineFetcher:
    """Serves a made-up page for https://example.test/<token>/<n>; a stable cacheKey like the real fetcher."""

    async def fetch(self, url: str) -> dict[str, str]:
        parts = url.removeprefix("https://example.test/").split("/")
        if not url.startswith("https://example.test/") or len(parts) != 2 or not parts[1].isdigit():
            raise RuntimeError(f"offline fetcher has no page for {url}")
        token, n = parts[0], int(parts[1])
        return {"url": url, "cacheKey": f"sources/offline-{token}-{n}.html", "title": f"Offline page {n}",
                "text": f"{_offline_quote(token, n)} The {token} signal in this made-up case is consistent."}


def _owner_ops(pid: str, spec: Any) -> tuple[list[Step], list[dict[str, Any]]]:
    """Research steps and ops for a persona that owns dimensions. Cite-capable personas search, fetch and cite
    three distinct sources and file findings citing them; the others (founder) file three graph findings.
    Both reach high confidence on every owned dimension."""
    tools = set(spec.tools)
    steps: list[Step] = []
    first: list[dict[str, Any]] = []
    if "report_read" in tools:
        first.append({"name": "report_read", "input": {"section": "all"}})
    cites = {"fetch_source", "cite"} <= tools
    if cites:
        if "web_search" in tools:
            first.append({"name": "web_search", "input": {"query": f"{pid} evidence"}})
        steps.append({"tool_calls": first})
        urls = [_offline_url(pid, n) for n in range(1, OFFLINE_SOURCES + 1)]
        steps.append({"tool_calls": [{"name": "fetch_source", "input": {"url": u}} for u in urls]})
        steps.append({"tool_calls": [
            {"name": "cite", "input": {"url": u, "title": f"Offline page {n}", "publisher": "Offline fixture",
                                       "kind": "industry-data", "quote": _offline_quote(pid, n)}}
            for n, u in enumerate(urls, start=1)]})
    elif first:
        steps.append({"tool_calls": first})
    ops: list[dict[str, Any]] = []
    for d in spec.owns:
        ids = [f"f-{pid}-{d}"] if cites else [f"f-{pid}-{d}-{n}" for n in range(1, OFFLINE_SOURCES + 1)]
        for n, fid in enumerate(ids, start=1):
            grounding: dict[str, Any] = ({"kind": "cited", "sourceIds": CITED} if cites else
                                         {"kind": "graph", "nodeIds": [f"n_offline_{n}"]})
            ops.append({"op": "addFinding", "finding": {
                "id": fid, "persona": pid, "dimension": d, "grounding": grounding,
                "text": f"Synthetic offline finding from {spec.name}."}})
        ops.append(offline_score(d, ids))
    return steps, ops


def offline_scripts() -> dict[str, list[Step]]:
    """Deterministic script per persona: owners research (search, fetch, cite) and file cited findings with
    explicit ids plus a scoring-model-2 `setScore`, so a full run is a decided `go` (every dimension high
    confidence, scores 7). The committee runs assess; intake and red team file a plain estimate finding."""
    out: dict[str, list[Step]] = {}
    for pid, persona in load_all().items():
        spec = persona.spec
        steps: list[Step] = []
        if "propose_patch" in spec.tools and pid not in ("intake", "ic") and spec.owns:
            steps, ops = _owner_ops(pid, spec)
        else:
            ops = []
            if "report_read" in spec.tools:
                steps.append({"tool_calls": [{"name": "report_read", "input": {"section": "all"}}]})
            if pid == "ic" and "engine_score" in spec.tools:
                steps.append({"tool_calls": [{"name": "engine_score", "input": {"op": "assess"}}]})
            if pid == "intake":
                thesis = "A synthetic offline thesis for a generic example idea."
                ops = [{"op": "setThesis", "thesis": thesis}]
                ops += [{"op": "setAssumption", "assumptionId": f"A{n}", "status": "open",
                         "text": f"Synthetic offline assumption {n}."} for n in (1, 2, 3)]
            elif "propose_patch" in spec.tools:
                fid = f"f-{pid}-{'verdict' if pid == 'ic' else 'note'}"
                ops = [{"op": "addFinding", "finding": {
                    "id": fid, "persona": pid, "text": f"Synthetic offline finding from {spec.name}.",
                    "grounding": {"kind": "estimate", "method": "offline fake"}}}]
        if "propose_patch" in spec.tools:
            steps.append({"tool_calls": [{"name": "propose_patch", "input": {
                "reason": "offline fake run", "ops": ops}}]})
        steps.append({"text": f"{spec.name} summary: offline fake run."})
        out[pid] = steps
    return out


class FakeSearch:
    def __init__(self, results: dict[str, list[dict[str, str]]] | None = None) -> None:
        self.results = results or {}

    async def search(self, query: str, max_results: int) -> list[dict[str, str]]:
        for k, v in self.results.items():
            if k.lower() in query.lower():
                return v[:max_results]
        return []


class FakeFetcher:
    def __init__(self, pages: dict[str, dict[str, str]] | None = None) -> None:
        self.pages = pages or {}

    async def fetch(self, url: str) -> dict[str, str]:
        page = self.pages.get(url)
        if page is None:
            raise RuntimeError(f"offline fetcher has no page for {url}")
        return {"url": url, "cacheKey": f"sources/{abs(hash(url))}.html", **page}


class FakeReports:
    def __init__(self, report: dict[str, Any]) -> None:
        self.report = report

    def read(self, idea_id: str) -> dict[str, Any]:
        return self.report


def offline_graph() -> dict[str, Any]:
    """A made-up builder graph whose node ids the offline founder script grounds its findings on."""
    nodes = [{"id": f"n_offline_{n}", "type": "Skill", "label": f"Offline skill {n}", "tier": "profile",
              "conf": "high", "status": "confirmed", "src": "offline:fixture"} for n in (1, 2, 3)]
    return {"userId": "u_example", "version": 1, "nodes": nodes, "edges": []}


class FakeGraph:
    def __init__(self, context: dict[str, Any] | None = None, graph: dict[str, Any] | None = None) -> None:
        self._ctx = context or {}
        self._graph = graph or {"userId": "u_example", "version": 1, "nodes": [], "edges": []}

    def context(self, user_id: str, idea_id: str | None = None) -> dict[str, Any]:
        return self._ctx

    def graph(self, user_id: str) -> dict[str, Any]:
        return self._graph


def _fake_coverage(inp: dict[str, Any]) -> dict[str, Any]:
    """Shape-valid empty `graph.coverage` (profile.schema.json CoverageResult): no rows, fit 0."""
    graph = inp.get("graph")
    version = graph.get("version") if isinstance(graph, dict) else None
    fd = inp.get("financeDerived")
    return {
        "rows": [],
        "founderFit": 0.0,
        "agentContext": {
            "graphVersion": version if isinstance(version, int) and version >= 1 else 1,
            "covered": [], "gaps": [], "constraints": [],
            "capacity": {"hoursPerWeek": 0, "hoursConfirmed": False},
            "financeDerived": dict(fd) if isinstance(fd, dict) else {},
            "planningStyle": [], "neverUsed": [],
        },
    }


def _fake_assessment(inp: dict[str, Any]) -> dict[str, Any]:
    """Shape-valid `score.assess` output (engine.schema Assessment) for builds without the PyO3 module.
    Computes nothing: overall 0, verdict `incomplete`, low confidence, every dimension at its stored score."""
    report = inp.get("report") if isinstance(inp.get("report"), dict) else {}
    dims = report.get("dimensions", [])
    funding = (report.get("scenario") or {}).get("funding", "bootstrapped")
    rows = [{"key": d.get("key", "unknown"), "assessed": d.get("assessed") is not False,
             "score": d.get("score", 0), "weightPoints": 1.0, "weightShare": 0.0, "core": False,
             "confidence": "low",
             "evidence": {"citedSources": 0, "graphFindings": 0, "estimates": 0, "acceptedAnswers": 0}}
            for d in dims]
    return {"model": 2 if report.get("scoringModel") == 2 else 1, "lens": funding,
            "gate": report.get("gate", 6.5), "overall": 0.0, "verdict": "incomplete", "confidence": "low",
            "assessed": sum(1 for r in rows if r["assessed"]), "total": len(rows), "dimensions": rows,
            "dealbreakers": [], "reasons": [{"code": "incomplete"}], "missingEvidence": []}


def _assess(inp: dict[str, Any]) -> dict[str, Any]:
    """`score.assess` through the real in-process engine when it is installed, else the mirrored shape."""
    from mye_kit.engine import EngineClient, EngineError, InProcessTransport

    try:
        out = EngineClient(InProcessTransport()).call("score.assess", inp)
    except EngineError as e:
        if str(e).startswith("engine_unavailable"):
            return _fake_assessment(inp)
        raise
    return out


def fake_engine(outputs: dict[str, Any] | None = None):
    outputs = outputs or {}

    def run(op: str, inp: dict[str, Any]) -> Any:
        if op in outputs:
            return outputs[op]
        if op == "graph.coverage":
            return _fake_coverage(inp)
        if op == "score.assess":
            return _assess(inp)
        return {"op": op, "ok": True}

    return run
