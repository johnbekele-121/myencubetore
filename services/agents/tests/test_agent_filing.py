"""Reserved filing calls, free fetch/search failures and honest failure accounting in AgentLoop."""

from __future__ import annotations

import dataclasses

import pytest
from mye_agents.agent import FILING_RESERVE, NO_FINDINGS, AgentInputs, AgentLoop
from mye_agents.fakes import FakeGraph, FakeProvider, FakeReports, FakeSearch, fake_engine
from mye_agents.llm.types import TextBlock
from mye_agents.personas import get
from mye_agents.search.errors import FetchError
from mye_agents.tools.registry import ToolContext
from mye_kit.engine import EngineClient, LocalTransport
from mye_kit.events import LocalBus

PAGE = {"title": "Page", "text": "The quick brown fox jumps over the lazy dog."}
SEARCH = {"tool_calls": [{"name": "web_search", "input": {"query": "bakeries"}}]}
FINDING = {"id": "f-market-one", "persona": "market", "text": "A synthetic finding.", "dimension": "market",
           "grounding": {"kind": "estimate", "method": "synthetic"}}
FILE = {"tool_calls": [{"name": "propose_patch", "input": {
    "reason": "test", "ops": [{"op": "addFinding", "finding": FINDING}]}}]}


class Router:
    def __init__(self, provider):
        self.provider = provider

    async def stream(self, tier, req, *, user_id, run_id, agent_id=""):
        async for ev in self.provider.stream(req, "fake-model"):
            yield ev


class DeadFetcher:
    def __init__(self):
        self.calls = 0

    async def fetch(self, url):
        self.calls += 1
        raise FetchError("HTTP 404")


def ctx_for(bus, pid="market", fetcher=None):
    return ToolContext(
        run_id="r_1", idea_id="idea-one", user_id="u_example", persona_id=pid, base_version=1,
        owns=tuple(get(pid).spec.owns), publisher=bus, engine=EngineClient(LocalTransport(fake_engine())),
        search=FakeSearch(), fetcher=fetcher or DeadFetcher(), reports=FakeReports({"sources": []}),
        graph=FakeGraph())


def inputs():
    return AgentInputs(run_id="r_1", idea_id="idea-one", user_id="u_example", raw_idea="A generic idea",
                       scenario={"market": "PL", "funding": "bootstrapped"}, base_version=1)


def capped(pid, n):
    p = get(pid)
    return dataclasses.replace(p, spec=p.spec.model_copy(update={"max_tool_calls": n}))


def texts(req):
    return [b.text for b in req.messages[-1].content if isinstance(b, TextBlock)]


async def test_last_calls_are_reserved_for_filing():
    prov = FakeProvider({"market": [SEARCH, SEARCH, SEARCH, FILE, {"text": "done"}]})
    bus = LocalBus()
    res = await AgentLoop(Router(prov), bus).run(capped("market", 6), inputs(), ctx_for(bus))
    assert res.ok and len(res.patches) == 1
    names = [{t.name for t in r.tools} for r in prov.requests]
    assert "web_search" in names[0] and "web_search" in names[2]
    assert names[3] == {"propose_patch", "cite"}  # 3 left, nothing filed: persona's own tools only
    assert texts(prov.requests[3]) == [
        f"You have {FILING_RESERVE} tool calls left. Stop researching and file your findings now with "
        "propose_patch (scores for your dimensions included)."]
    assert "web_search" in names[4]  # filed: the offer is back to normal for the closing turn
    assert not any("tool calls left" in t for t in texts(prov.requests[1]) + texts(prov.requests[2]))


async def test_no_restriction_once_a_proposal_is_recorded():
    prov = FakeProvider({"market": [FILE, SEARCH, SEARCH, SEARCH, {"text": "done"}]})
    bus = LocalBus()
    res = await AgentLoop(Router(prov), bus).run(capped("market", 4), inputs(), ctx_for(bus))
    assert res.ok
    assert all("web_search" in {t.name for t in r.tools} for r in prov.requests[1:])


async def test_filing_mode_rejects_research_tools():
    prov = FakeProvider({"market": [SEARCH]})  # keeps researching despite the note
    bus = LocalBus()
    res = await AgentLoop(Router(prov), bus).run(capped("market", 5), inputs(), ctx_for(bus))
    assert not res.ok and res.error == NO_FINDINGS
    results = [b for m in prov.requests[-1].messages for b in m.content if hasattr(b, "is_error")]
    assert any("not allowed" in b.content for b in results if b.is_error)


async def test_failed_fetches_are_free_up_to_four():
    fetch = {"tool_calls": [{"name": "fetch_source", "input": {"url": "https://example.com/missing"}}]}
    prov = FakeProvider({"market": [fetch] * 6 + [FILE, {"text": "done"}]})
    bus = LocalBus()
    fetcher = DeadFetcher()
    ctx = ctx_for(bus, fetcher=fetcher)
    res = await AgentLoop(Router(prov), bus).run(capped("market", 20), inputs(), ctx)
    assert res.ok
    assert fetcher.calls == 6
    assert res.tool_calls == 3  # 2 failures past the free four + the filing call


async def test_successful_fetches_are_not_free():
    fetch = {"tool_calls": [{"name": "fetch_source", "input": {"url": "https://example.com/a"}}]}

    class Fetcher:
        async def fetch(self, url):
            return {"url": url, "cacheKey": "k", **PAGE}

    prov = FakeProvider({"market": [fetch, fetch, FILE, {"text": "done"}]})
    bus = LocalBus()
    ctx = ctx_for(bus, fetcher=Fetcher())
    res = await AgentLoop(Router(prov), bus).run(capped("market", 20), inputs(), ctx)
    assert res.ok and res.tool_calls == 3


@pytest.mark.parametrize("pid", ["market", "ic"])
async def test_owner_or_verdict_persona_without_proposal_fails(pid):
    prov = FakeProvider({pid: [{"text": "I looked around."}]})
    bus = LocalBus()
    res = await AgentLoop(Router(prov), bus).run(get(pid), inputs(), ctx_for(bus, pid))
    assert not res.ok and res.error == NO_FINDINGS
    done = bus.of_type("agent.done")[0]
    assert done["ok"] is False and done["error"] == NO_FINDINGS


@pytest.mark.parametrize("pid", ["intake", "redteam"])
async def test_non_owner_dossier_persona_may_end_without_proposal(pid):
    prov = FakeProvider({pid: [{"text": "Nothing to add."}]})
    bus = LocalBus()
    res = await AgentLoop(Router(prov), bus).run(get(pid), inputs(), ctx_for(bus, pid))
    assert res.ok


async def test_chat_style_loop_is_not_strict():
    prov = FakeProvider({"market": [{"text": "An answer."}]})
    bus = LocalBus()
    res = await AgentLoop(Router(prov), bus, strict_filing=False).run(get("market"), inputs(), ctx_for(bus))
    assert res.ok
