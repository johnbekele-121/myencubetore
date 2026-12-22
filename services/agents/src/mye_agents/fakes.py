"""Offline doubles for local dev, tests and evals. No network."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any


@dataclass
class Block:
    type: str
    text: str = ""
    id: str = ""
    name: str = ""
    input: dict[str, Any] = field(default_factory=dict)


@dataclass
class FakeUsage:
    input_tokens: int = 100
    output_tokens: int = 50


@dataclass
class FakeResponse:
    content: list[Block]
    stop_reason: str
    usage: FakeUsage = field(default_factory=FakeUsage)


class ScriptedModel:
    """Replays a script: each step is {"tool_use": {name, input}} | {"tools": [...]} | {"text": "..."}."""

    def __init__(self, script: list[dict[str, Any]]) -> None:
        self.script, self.i, self.requests = script, 0, []
        self.messages = self

    def create(self, **kwargs: Any) -> FakeResponse:
        self.requests.append(kwargs)
        step = self.script[min(self.i, len(self.script) - 1)]
        self.i += 1
        uses = step.get("tools") or ([step["tool_use"]] if "tool_use" in step else [])
        if uses:
            blocks = [Block("tool_use", id=f"tu_{self.i}_{n}", name=u["name"], input=u.get("input", {}))
                      for n, u in enumerate(uses)]
            if step.get("text"):
                blocks.insert(0, Block("text", text=step["text"]))
            return FakeResponse(blocks, "tool_use")
        return FakeResponse([Block("text", text=step.get("text", ""))], "end_turn")


class FakeFactory:
    def __init__(self, model: Any) -> None:
        self.model = model

    def anthropic(self, api_key: str | None) -> Any:
        return self.model

    def bedrock(self, region: str) -> Any:
        return self.model


class FakeSearch:
    def __init__(self, results: dict[str, list[dict[str, str]]] | None = None) -> None:
        self.results = results or {}

    def search(self, query: str, max_results: int) -> list[dict[str, str]]:
        for k, v in self.results.items():
            if k.lower() in query.lower():
                return v[:max_results]
        return []


class FakeFetcher:
    def __init__(self, pages: dict[str, dict[str, str]] | None = None) -> None:
        self.pages = pages or {}

    def fetch(self, url: str) -> dict[str, str]:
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

    def context(self, user_id: str) -> dict[str, Any]:
        return self._ctx

    def graph(self, user_id: str) -> dict[str, Any]:
        return self._graph


def fake_engine(outputs: dict[str, Any] | None = None):
    outputs = outputs or {}

    def run(op: str, inp: dict[str, Any]) -> Any:
        return outputs.get(op, {"op": op, "ok": True})

    return run
