"""Built-in tools. Schemas are what the model sees; keep descriptions precise and short."""

from __future__ import annotations

from typing import Any

from mye_kit.contracts import PatchAuthor, ReportPatch, Source
from pydantic import ValidationError

from .registry import ToolContext, ToolError, tool, validate_patch

_STR = {"type": "string"}


@tool("web_search", "Search the web. Returns [{title, url, snippet}]. Prefer primary sources.",
      {"properties": {"query": _STR, "max_results": {"type": "integer", "minimum": 1, "maximum": 10}},
       "required": ["query"]})
async def web_search(ctx: ToolContext, a: dict[str, Any]) -> dict[str, Any]:
    return {"results": await ctx.search.search(a["query"], int(a.get("max_results", 5)))}


@tool("fetch_source", "Fetch a URL and return its readable text (truncated) so you can quote it.",
      {"properties": {"url": {"type": "string", "format": "uri"}}, "required": ["url"]})
async def fetch_source(ctx: ToolContext, a: dict[str, Any]) -> dict[str, Any]:
    page = await ctx.fetcher.fetch(a["url"])
    ctx.fetched[a["url"]] = page
    return {"url": page["url"], "title": page.get("title", ""), "text": page.get("text", "")[:6000]}


@tool("cite", "Register a source you fetched, with the exact supporting quote. Returns {sourceId}.",
      {"properties": {"url": _STR, "title": _STR, "publisher": _STR, "quote": _STR,
                      "kind": {"enum": ["statute", "regulation", "case-law", "government-data",
                                        "industry-data", "research", "company", "pricing", "docs"]}},
       "required": ["url", "title", "publisher", "kind", "quote"]})
async def cite(ctx: ToolContext, a: dict[str, Any]) -> dict[str, Any]:
    page = ctx.fetched.get(a["url"])
    if page is None:
        raise ToolError("fetch_source this URL before citing it")
    if a["quote"].strip().lower()[:60] not in page.get("text", "").lower():
        raise ToolError("quote not found in the fetched text; quote it verbatim")
    existing = [s.id for s in ctx.sources] + [
        s["id"] for s in ctx.reports.read(ctx.idea_id).get("sources", [])]
    src = Source(id=max(existing, default=0) + 1, title=a["title"], publisher=a["publisher"], kind=a["kind"],
                 url=a["url"], quote=a["quote"], cache_key=page.get("cacheKey"))
    ctx.sources.append(src)
    return {"sourceId": src.id}


@tool("graph_query", "Read the builder graph. kind=context: tier-filtered capabilities, gaps, capacity and "
      "derived finance. kind=graph: profile-tier nodes and edges.",
      {"properties": {"kind": {"enum": ["context", "graph"]}}, "required": ["kind"]})
async def graph_query(ctx: ToolContext, a: dict[str, Any]) -> dict[str, Any]:
    return ctx.graph.context(ctx.user_id) if a["kind"] == "context" else ctx.graph.graph(ctx.user_id)


@tool("engine_score", "Score engine. op=overall: weighted overall + gate for the current report. "
      "op=applyPatch: preview a patch's effect.",
      {"properties": {"op": {"enum": ["overall", "applyPatch"]},
                      "patch": {"type": "object"}}, "required": ["op"]})
async def engine_score(ctx: ToolContext, a: dict[str, Any]) -> dict[str, Any]:
    report = ctx.reports.read(ctx.idea_id)
    if a["op"] == "overall":
        return ctx.engine.call("score.overall", {"report": report})
    return ctx.engine.call("score.applyPatch", {"report": report, "patch": a.get("patch", {})})


@tool("engine_finance",
      "Finance engine: unit economics, payback, break-even and funding paths. Never compute "
      "these yourself.",
      {"properties": {"inputs": {"type": "object", "description": "prices, volumes, fees, costs, budget"}},
       "required": ["inputs"]})
async def engine_finance(ctx: ToolContext, a: dict[str, Any]) -> dict[str, Any]:
    return ctx.engine.call("finance.plan", a["inputs"])


@tool("engine_coverage",
      "Coverage engine: match requirements [{capability, need 1-3, critical, phase}] against "
      "the builder graph. Returns rows with status and evidence node ids, plus founderFit.",
      {"properties": {"requirements": {"type": "array", "items": {"type": "object"}}},
       "required": ["requirements"]})
async def engine_coverage(ctx: ToolContext, a: dict[str, Any]) -> dict[str, Any]:
    return ctx.engine.call("graph.coverage", {"graph": ctx.graph.graph(ctx.user_id),
                                              "requirements": a["requirements"]})


@tool("report_read", "Read the current report version (thesis, dimensions, findings, assumptions, sources).",
      {"properties": {"section": {"enum": ["all", "findings", "assumptions", "dimensions", "sources"]}}})
async def report_read(ctx: ToolContext, a: dict[str, Any]) -> dict[str, Any]:
    report = ctx.reports.read(ctx.idea_id)
    sec = a.get("section", "all")
    return report if sec == "all" else {sec: report.get(sec, [])}


@tool("propose_patch", "Propose report changes. ops follow patch.schema.json (addFinding, removeFinding, "
      "setAssumption (assumptionId, status, text), setThesis (thesis), setScore, adjustScore, "
      "setScenario, addSource). The API validates and applies.",
      {"properties": {"reason": _STR, "ops": {"type": "array", "minItems": 1, "items": {"type": "object"}}},
       "required": ["reason", "ops"]})
async def propose_patch(ctx: ToolContext, a: dict[str, Any]) -> dict[str, Any]:
    ops = list(a["ops"])
    ops += [{"op": "addSource", "source": s.dump()} for s in ctx.sources
            if not any(o.get("op") == "addSource" and o["source"]["id"] == s.id for o in ops)]
    try:
        patch = ReportPatch(idea_id=ctx.idea_id, base_version=ctx.base_version, reason=a["reason"],
                            author=PatchAuthor(kind="persona", id=ctx.persona_id, run_id=ctx.run_id),
                            ops=ops[:50])
    except ValidationError as e:
        raise ToolError(f"invalid patch: {e.errors()[0]['loc']}: {e.errors()[0]['msg']}") from None
    validate_patch(ctx, patch)
    ctx.patches.append(patch)
    ctx.publisher.publish(ctx.run_id, "report.patch.proposed", patch=patch.dump())
    return {"accepted": True, "ops": len(patch.ops)}


@tool("ask_founder", "Queue a grilling question for the founder's Q&A, with a 4-check rubric.",
      {"properties": {"question": _STR, "why": _STR, "dimension": _STR,
                      "rubric": {"type": "array", "minItems": 4, "maxItems": 4, "items": _STR}},
       "required": ["question", "why", "dimension", "rubric"]})
async def ask_founder(ctx: ToolContext, a: dict[str, Any]) -> dict[str, Any]:
    q = {"by": ctx.persona_id, **{k: a[k] for k in ("question", "why", "dimension", "rubric")}}
    ctx.questions.append(q)
    return {"queued": len(ctx.questions)}
