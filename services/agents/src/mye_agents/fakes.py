"""Offline doubles for local dev, tests and evals. No network."""

from __future__ import annotations

import asyncio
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
    Usage,
)
from .personas import load_all

Step = dict[str, Any]


class FakeProvider:
    """Provider-neutral scripted model. Stateless: the step is the count of assistant messages so far."""

    def __init__(self, scripts: dict[str, list[Step]] | None = None, default: list[Step] | None = None, *,
                 id: str = "fake", latency_s: float = 0.0, chunk_chars: int = 40) -> None:
        self.id = id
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
        idx = min(idx, len(script) - 1)
        step = script[idx]
        if self.latency_s:
            await asyncio.sleep(self.latency_s)
        text = step.get("text", "")
        for k in range(0, len(text), self.chunk_chars):
            yield TextDelta(text[k:k + self.chunk_chars])
        calls = [ToolCall(f"fake_{persona}_{idx}_{n}", c["name"], dict(c.get("input", {})))
                 for n, c in enumerate(step.get("tool_calls", []))]
        for call in calls:
            yield ToolCallReady(call)
        content: list[TextBlock | ToolCall] = ([TextBlock(text)] if text else []) + calls
        yield Done(ChatResponse(content, "tool_use" if calls else "end_turn",
                                Usage(input_tokens=100, output_tokens=50), model))

    async def list_models(self) -> list[str]:
        return ["fake-model"]


def offline_scripts() -> dict[str, list[Step]]:
    """Deterministic 3-step script per persona: read the report, propose a valid patch, summarise."""
    out: dict[str, list[Step]] = {}
    for pid, persona in load_all().items():
        spec = persona.spec
        steps: list[Step] = []
        if "report_read" in spec.tools:
            steps.append({"tool_calls": [{"name": "report_read", "input": {"section": "all"}}]})
        if "propose_patch" in spec.tools:
            if pid == "intake":
                ops: list[dict[str, Any]] = [
                    {"op": "setThesis", "thesis": "A synthetic offline thesis for a generic example idea."}]
                ops += [{"op": "setAssumption", "assumptionId": f"A{n}", "status": "open",
                         "text": f"Synthetic offline assumption {n}."} for n in (1, 2, 3)]
            else:
                dims: list[str | None] = list(spec.owns) or [None]
                ops = []
                for d in dims:
                    finding: dict[str, Any] = {
                        "id": f"f-{pid}-{d}" if d else f"f-{pid}", "persona": pid,
                        "text": f"Synthetic offline finding from {spec.name}.",
                        "grounding": {"kind": "estimate", "method": "offline fake"}}
                    if d:
                        finding["dimension"] = d
                    ops.append({"op": "addFinding", "finding": finding})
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


def fake_engine(outputs: dict[str, Any] | None = None):
    outputs = outputs or {}

    def run(op: str, inp: dict[str, Any]) -> Any:
        if op in outputs:
            return outputs[op]
        if op == "graph.coverage":
            return _fake_coverage(inp)
        return {"op": op, "ok": True}

    return run
