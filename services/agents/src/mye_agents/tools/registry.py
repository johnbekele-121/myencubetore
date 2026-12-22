"""Tool registry. Each tool has a JSON input schema (sent to the model) and an async handler(ctx, args).

Personas get only the tools listed in their frontmatter (`tool_defs(spec)`).
External effects go through interfaces on ToolContext (search, fetcher, engine, reports, graph, publisher)
so tests and evals inject fakes and never touch the network.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any, Protocol

import jsonschema
from mye_kit.contracts import PersonaSpec, ReportPatch, Source
from mye_kit.engine import EngineClient
from mye_kit.events import EventPublisher

from ..llm.types import ToolSpec


class ToolError(RuntimeError):
    """Returned to the model as an is_error tool_result (the loop continues)."""


class Search(Protocol):
    async def search(self, query: str, max_results: int) -> list[dict[str, str]]: ...


class Fetcher(Protocol):
    async def fetch(self, url: str) -> dict[str, str]: ...  # {url, title, text, cacheKey}


class ReportReader(Protocol):
    def read(self, idea_id: str) -> dict[str, Any]: ...  # Report JSON (schema-shaped)


class GraphReader(Protocol):
    def context(self, user_id: str) -> dict[str, Any]: ...  # tier-filtered agent context
    def graph(self, user_id: str) -> dict[str, Any]: ...    # BuilderGraph JSON (profile tier only)


@dataclass
class ToolContext:
    run_id: str
    idea_id: str
    user_id: str
    persona_id: str
    base_version: int
    publisher: EventPublisher
    engine: EngineClient
    search: Search
    fetcher: Fetcher
    reports: ReportReader
    graph: GraphReader
    sources: list[Source] = field(default_factory=list)
    fetched: dict[str, dict[str, str]] = field(default_factory=dict)
    patches: list[ReportPatch] = field(default_factory=list)
    questions: list[dict[str, Any]] = field(default_factory=list)
    calls: list[str] = field(default_factory=list)
    owns: tuple[str, ...] = ()  # dimensions this persona owns (from its spec)


Handler = Callable[[ToolContext, dict[str, Any]], Awaitable[dict[str, Any]]]


@dataclass(frozen=True)
class Tool:
    name: str
    description: str
    input_schema: dict[str, Any]
    handler: Handler

    def definition(self) -> dict[str, Any]:
        return {"name": self.name, "description": self.description, "input_schema": self.input_schema}


REGISTRY: dict[str, Tool] = {}


def tool(name: str, description: str, schema: dict[str, Any]) -> Callable[[Handler], Handler]:
    def wrap(fn: Handler) -> Handler:
        REGISTRY[name] = Tool(name, description,
                              {"type": "object", "additionalProperties": False, **schema}, fn)
        return fn

    return wrap


def tool_defs(spec: PersonaSpec) -> list[dict[str, Any]]:
    from . import builtin  # noqa: F401  (registers tools)

    return [REGISTRY[t].definition() for t in spec.tools]


def tool_specs(spec: PersonaSpec) -> list[ToolSpec]:
    from . import builtin  # noqa: F401  (registers tools)

    return [ToolSpec(t.name, t.description, t.input_schema) for t in (REGISTRY[n] for n in spec.tools)]


async def run_tool(name: str, ctx: ToolContext, args: dict[str, Any], allowed: list[str]) -> dict[str, Any]:
    from . import builtin  # noqa: F401

    if name not in allowed:
        raise ToolError(f"tool {name!r} is not allowed for persona {ctx.persona_id}")
    if "__invalid_json__" in args:
        raise ToolError("arguments were not valid JSON; call the tool again with a JSON object")
    t = REGISTRY[name]
    validator = jsonschema.Draft202012Validator(
        t.input_schema, format_checker=jsonschema.Draft202012Validator.FORMAT_CHECKER)
    if err := next(iter(sorted(validator.iter_errors(args), key=lambda e: list(e.absolute_path))), None):
        where = "/".join(str(p) for p in err.absolute_path) or "(root)"
        raise ToolError(f"invalid arguments at {where}: {err.message[:200]}")
    ctx.calls.append(name)
    return await t.handler(ctx, args)


def validate_patch(ctx: ToolContext, patch: ReportPatch) -> None:
    """Grounding integrity: cited source ids must exist in this run or the current report."""
    known = {s.id for s in ctx.sources} | {s["id"] for s in ctx.reports.read(ctx.idea_id).get("sources", [])}
    for op in patch.ops:
        if op.op == "addFinding" and op.finding.grounding.kind == "cited":
            missing = set(op.finding.grounding.source_ids) - known
            if missing:
                raise ToolError(
                    f"finding {op.finding.id} cites unknown source ids {sorted(missing)}; call cite first")
