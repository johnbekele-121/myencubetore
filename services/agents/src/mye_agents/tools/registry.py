"""Tool registry. Each tool has a JSON input schema (sent to the model) and an async handler(ctx, args).

Personas get only the tools listed in their frontmatter (`tool_defs(spec)`).
External effects go through interfaces on ToolContext (search, fetcher, engine, reports, graph, publisher)
so tests and evals inject fakes and never touch the network.
"""

from __future__ import annotations

import json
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
    def context(self, user_id: str, idea_id: str | None = None) -> dict[str, Any]: ...  # tier-filtered
    def graph(self, user_id: str) -> dict[str, Any]: ...    # BuilderGraph JSON (profile tier only)


@dataclass(frozen=True)
class RescoreGuard:
    """Set on the context of a re-score run: `propose_patch` then accepts exactly one `adjustScore` on
    `dimension` whose evidenceIds include at least one finding the founder's answers added, and whose delta
    is 1 or -1 when every answer of the run is partial."""

    dimension: str
    answer_finding_ids: frozenset[str]
    partial_only: bool = False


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
    rescore: RescoreGuard | None = None  # re-score runs only (rescore.py)


Handler = Callable[[ToolContext, dict[str, Any]], Awaitable[dict[str, Any]]]


@dataclass(frozen=True)
class Tool:
    name: str
    description: str
    input_schema: dict[str, Any]
    handler: Handler
    hint: str = ""

    def definition(self) -> dict[str, Any]:
        return {"name": self.name, "description": self.description, "input_schema": self.input_schema}


REGISTRY: dict[str, Tool] = {}


def tool(name: str, description: str, schema: dict[str, Any], hint: str = "") -> Callable[[Handler], Handler]:
    def wrap(fn: Handler) -> Handler:
        REGISTRY[name] = Tool(name, description,
                              {"type": "object", "additionalProperties": False, **schema}, fn, hint)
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
    args = _decode_json_arrays(t.input_schema, args)
    validator = jsonschema.Draft202012Validator(
        t.input_schema, format_checker=jsonschema.Draft202012Validator.FORMAT_CHECKER)
    errs = sorted(validator.iter_errors(args),
                  key=lambda e: (len(e.absolute_path), [str(p) for p in e.absolute_path]))
    if errs:
        raise ToolError(format_errors("invalid arguments", flatten_errors(errs), t.hint))
    ctx.calls.append(name)
    return await t.handler(ctx, args)


def _decode_json_arrays(schema: dict[str, Any], args: dict[str, Any]) -> dict[str, Any]:
    """Models sometimes send an array argument as a JSON-encoded string: decode it when it parses to an
    array; anything else is left for the schema to refuse as today."""
    out = args
    for key, spec in schema.get("properties", {}).items():
        v = args.get(key)
        if spec.get("type") == "array" and isinstance(v, str):
            try:
                parsed = json.loads(v)
            except ValueError:
                continue
            if isinstance(parsed, list):
                out = {**out, key: parsed}
    return out


def format_path(path: Any) -> str:
    out = ""
    for p in path:
        out += f"[{p}]" if isinstance(p, int) else (f".{p}" if out else str(p))
    return out or "(root)"


def flatten_errors(errs: list[Any]) -> list[tuple[str, str]]:
    """(path, message) pairs. For oneOf/anyOf, descend into the branch whose const discriminator matched."""
    out: list[tuple[str, str]] = []
    for e in errs:
        if e.context:
            groups: dict[int, list[Any]] = {}
            for sub in e.context:
                groups.setdefault(sub.schema_path[0], []).append(sub)
            matched = [v for v in groups.values() if not any(x.validator == "const" for x in v)]
            if matched:
                best = min(matched, key=len)
                out.extend(flatten_errors(sorted(best, key=lambda x: len(x.absolute_path))))
                continue
            consts = [x for v in groups.values() for x in v if x.validator == "const"]
            names = sorted({str(x.validator_value) for x in consts})
            out.append((format_path(consts[0].absolute_path), f"must be one of {names}"))
            continue
        out.append((format_path(e.absolute_path), e.message[:160]))
    seen: set[tuple[str, str]] = set()
    return [x for x in out if not (x in seen or seen.add(x))]


def format_errors(prefix: str, errs: list[tuple[str, str]], hint: str = "", limit: int = 5) -> str:
    lines = [f"{p}: {m}" for p, m in errs[:limit]]
    more = f" (+{len(errs) - limit} more)" if len(errs) > limit else ""
    return f"{prefix}{more}: " + "; ".join(lines) + (f". {hint}" if hint else "")


def validate_patch(ctx: ToolContext, patch: ReportPatch) -> None:
    """Grounding integrity: cited source ids must exist in this run or the current report."""
    known = {s.id for s in ctx.sources} | {s["id"] for s in ctx.reports.read(ctx.idea_id).get("sources", [])}
    for op in patch.ops:
        if op.op == "addFinding" and op.finding.grounding.kind == "cited":
            missing = set(op.finding.grounding.source_ids) - known
            if missing:
                raise ToolError(
                    f"finding {op.finding.id} cites unknown source ids {sorted(missing)}; call cite first")
