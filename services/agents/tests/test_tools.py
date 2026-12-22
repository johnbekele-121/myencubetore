from __future__ import annotations

import pytest
from mye_agents.fakes import FakeFetcher, FakeGraph, FakeReports, FakeSearch, fake_engine
from mye_agents.llm.types import ToolSpec
from mye_agents.personas import get
from mye_agents.tools.registry import ToolContext, ToolError, run_tool, tool_specs
from mye_kit.engine import EngineClient, LocalTransport
from mye_kit.events import LocalBus

PAGE = {"title": "Page", "text": "The quick brown fox jumps over the lazy dog."}
ALL = ["web_search", "fetch_source", "cite", "propose_patch", "ask_founder", "report_read"]


@pytest.fixture
def bus(tmp_path):
    return LocalBus(tmp_path)


@pytest.fixture
def ctx(bus):
    return ToolContext(
        run_id="r_1", idea_id="idea-one", user_id="u_example", persona_id="market", base_version=1,
        publisher=bus, engine=EngineClient(LocalTransport(fake_engine())),
        search=FakeSearch({"fox": [{"title": "t", "url": "https://x.test/a", "snippet": "s"}]}),
        fetcher=FakeFetcher({"https://x.test/a": PAGE}),
        reports=FakeReports({"sources": []}), graph=FakeGraph())


async def test_not_allowed(ctx):
    with pytest.raises(ToolError, match="not allowed"):
        await run_tool("cite", ctx, {}, ["report_read"])


async def test_invalid_json_marker(ctx):
    with pytest.raises(ToolError, match="not valid JSON"):
        await run_tool("web_search", ctx, {"__invalid_json__": "{"}, ALL)


async def test_schema_violation(ctx):
    with pytest.raises(ToolError, match="query"):
        await run_tool("web_search", ctx, {}, ALL)
    with pytest.raises(ToolError, match="max_results"):
        await run_tool("web_search", ctx, {"query": "fox", "max_results": 99}, ALL)


async def test_search_and_fetch_async(ctx):
    res = await run_tool("web_search", ctx, {"query": "the fox"}, ALL)
    assert res["results"][0]["url"] == "https://x.test/a"
    page = await run_tool("fetch_source", ctx, {"url": "https://x.test/a"}, ALL)
    assert page["title"] == "Page"


async def test_cite_requires_fetch_and_verbatim_quote(ctx):
    args = {"url": "https://x.test/a", "title": "T", "publisher": "P", "kind": "docs",
            "quote": "quick brown fox"}
    with pytest.raises(ToolError, match="fetch_source"):
        await run_tool("cite", ctx, args, ALL)
    await run_tool("fetch_source", ctx, {"url": "https://x.test/a"}, ALL)
    with pytest.raises(ToolError, match="verbatim"):
        await run_tool("cite", ctx, {**args, "quote": "a slow green turtle"}, ALL)
    assert await run_tool("cite", ctx, args, ALL) == {"sourceId": 1}
    assert [s.id for s in ctx.sources] == [1]


async def test_propose_patch_emits_event_and_accepts_new_ops(ctx, bus):
    ops = [{"op": "setThesis", "thesis": "A generic synthetic thesis."},
           {"op": "setAssumption", "assumptionId": "A1", "status": "open", "text": "Synthetic assumption."}]
    res = await run_tool("propose_patch", ctx, {"reason": "test", "ops": ops}, ALL)
    assert res == {"accepted": True, "ops": 2}
    events = bus.of_type("report.patch.proposed")
    assert len(events) == 1
    assert len(ctx.patches) == 1


async def test_propose_patch_invalid_op(ctx):
    with pytest.raises(ToolError, match="invalid patch"):
        await run_tool("propose_patch", ctx, {"reason": "test", "ops": [{"op": "nope"}]}, ALL)


async def test_ask_founder_queue(ctx):
    args = {"question": "Who pays?", "why": "buyer unclear", "dimension": "gtm",
            "rubric": ["a", "b", "c", "d"]}
    assert await run_tool("ask_founder", ctx, args, ALL) == {"queued": 1}
    assert ctx.questions[0]["by"] == "market"


async def test_engine_tool_sync_engine(ctx):
    res = await run_tool("engine_finance", ctx, {"inputs": {}}, ["engine_finance"])
    assert res["ok"] is True


def test_tool_specs_neutral():
    specs = tool_specs(get("intake").spec)
    assert all(isinstance(s, ToolSpec) for s in specs)
    assert [s.name for s in specs] == get("intake").spec.tools
