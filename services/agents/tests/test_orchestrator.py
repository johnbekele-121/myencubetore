from __future__ import annotations

import asyncio

import pytest
from mye_agents.agent import AgentLoop, AgentResult
from mye_agents.fakes import (
    FakeGraph,
    FakeProvider,
    OfflineFetcher,
    OfflineSearch,
    fake_engine,
    offline_graph,
    offline_scripts,
)
from mye_agents.llm.config import ProviderConfig
from mye_agents.llm.provider import ProviderError
from mye_agents.orchestrator import Pipeline, RunRequest, ToolDeps
from mye_agents.personas import load_all
from mye_agents.router import InMemoryBudget, NoProviderAvailable, Router
from mye_agents.sinks import BundleSink
from mye_kit.contracts import ReportPatch, Source
from mye_kit.engine import EngineClient, LocalTransport
from mye_kit.events import LocalBus

ROUTING = {
    "order": ["fake"],
    "tiers": {"fast": {"maxTokens": 2048}, "standard": {"maxTokens": 4096}, "deep": {"maxTokens": 8192}},
    "prices": {},
    "budget": {"dailyTokensPerUser": 0},
}
WAVE1 = ["compliance", "customer", "intel", "market", "tech"]
IDEA = "An example marketplace connecting small bakeries with local cafes."


class ScriptedProvider(FakeProvider):
    def __init__(self, scripts=None, *, latencies=None, fail=(), **kw):
        super().__init__(scripts if scripts is not None else offline_scripts(), **kw)
        self.latencies = latencies or {}
        self.fail = set(fail)

    async def stream(self, req, model):
        persona = req.tags.get("persona", "")
        if persona in self.fail:
            raise ProviderError("boom secret-ish provider text")
        if persona in self.latencies:
            await asyncio.sleep(self.latencies[persona])
        async for ev in super().stream(req, model):
            yield ev


def make_router(provider, budget=None, limit=0):
    cfg = ProviderConfig(id="fake", protocol="openai", base_url="http://fake", api_key=None,
                         models={"fast": "fake-model", "standard": "fake-model", "deep": "fake-model"})
    routing = {**ROUTING, "budget": {"dailyTokensPerUser": limit}}
    return Router([cfg], routing=routing, factory=lambda c: provider, budget=budget)


def deps():
    return ToolDeps(engine=EngineClient(LocalTransport(fake_engine())), search=OfflineSearch(),
                    fetcher=OfflineFetcher(), graph=FakeGraph(graph=offline_graph()))


def req(personas=None):
    return RunRequest(run_id="run1", idea_id="idea1", user_id="u1", raw_idea=IDEA,
                      scenario={"market": "PL", "funding": "bootstrapped"}, personas=personas)


def build(provider=None, *, router=None, **kw):
    provider = provider or ScriptedProvider()
    bus, sink = LocalBus(), BundleSink()
    pipe = Pipeline(router=router or make_router(provider), publisher=bus, sink=sink, tools=deps(), **kw)
    return pipe, bus, sink


def idx(events, type, agent=None, last=False):
    hits = [i for i, e in enumerate(events)
            if e["type"] == type and (agent is None or e.get("agentId") == agent)]
    return hits[-1] if last else hits[0]


async def test_full_run():
    pipe, bus, sink = build()
    res = await pipe.run(req())
    assert res.ok and not res.failed and not res.rejected
    ev = bus.events
    assert ev[0]["type"] == "run.started" and ev[0]["mode"] == "pipeline"
    assert ev[-1]["type"] == "run.done" and ev[-1]["failed"] == []
    ids = ev[0]["agents"]
    assert sorted(ids) == sorted(load_all())
    for pid in ids:
        assert any(e["type"] == "agent.started" and e["agentId"] == pid for e in ev)
    waves = {pid: p.spec.wave for pid, p in load_all().items()}
    for pid in ids:
        for other in ids:
            if waves[pid] < waves[other]:
                assert idx(ev, "agent.done", pid, last=True) < idx(ev, "agent.started", other)
    bundle = sink.bundle()
    assert res.version == 1 + len(bundle["patches"]) == bundle["report"]["version"]
    assert bundle["patches"]
    assert bundle["report"]["thesis"] == "A synthetic offline thesis for a generic example idea."
    assert res.usage.input_tokens > 0 and res.results["intake"].ok


async def test_wave1_overlap():
    pipe, bus, _ = build(ScriptedProvider(latency_s=0.05))
    await pipe.run(req())
    ev = bus.events
    first_done = min(idx(ev, "agent.done", p) for p in WAVE1)
    assert all(idx(ev, "agent.started", p) < first_done for p in WAVE1)


async def test_concurrency_cap():
    pipe, bus, _ = build(ScriptedProvider(latency_s=0.01), max_concurrency=2)
    await pipe.run(req())
    live = peak = 0
    for e in bus.events:
        if e["type"] == "agent.started":
            live += 1
            peak = max(peak, live)
        elif e["type"] == "agent.done":
            live -= 1
    assert peak == 2 and live == 0


async def test_isolation():
    seen: dict[str, dict] = {}
    snaps: dict[str, object] = {}

    class Spy:
        def __init__(self, inner):
            self.inner = inner

        async def run(self, persona, inputs, ctx):
            snap = ctx.reports.read(ctx.idea_id)
            seen[persona.id] = {"findings": len(snap["findings"]), "version": snap["version"],
                                "base": ctx.base_version, "inputs_base": inputs.base_version}
            snaps[persona.id] = snap
            res = await self.inner.run(persona, inputs, ctx)
            assert ctx.reports.read(ctx.idea_id) is snap
            return res

    pipe, _, _ = build(loop_factory=lambda r, p: Spy(AgentLoop(r, p)),
                       provider=ScriptedProvider(latency_s=0.01))
    await pipe.run(req())
    w1 = {seen[p]["version"] for p in WAVE1}
    assert len(w1) == 1 and all(seen[p]["findings"] == 0 for p in WAVE1)
    assert all(seen[p]["base"] == seen[p]["inputs_base"] == seen[p]["version"] for p in WAVE1)
    assert seen["cfo"]["findings"] > 0 and seen["cfo"]["version"] > seen["market"]["version"]


async def test_deterministic_patch_order():
    lat = {"compliance": 0.08, "customer": 0.06, "intel": 0.04, "market": 0.02, "tech": 0.0}
    pipe, bus, sink = build(ScriptedProvider(latencies=lat), personas=load_all())
    await pipe.run(req())
    done_order = [e["agentId"] for e in bus.events if e["type"] == "agent.done" and e["agentId"] in WAVE1]
    assert done_order == list(reversed(WAVE1))
    authors = [p["author"]["id"] for p in sink.bundle()["patches"]]
    wave1_authors = [a for a in authors if a in WAVE1]
    assert wave1_authors == sorted(wave1_authors)


def cited_script(pid, fid):
    # propose_patch appends addSource ops for ctx.sources (what the `cite` tool fills in)
    ops = [{"op": "addFinding", "finding": {"id": fid, "persona": pid, "text": "Cited finding.",
                                            "grounding": {"kind": "cited", "sourceIds": [1]}}}]
    return [{"tool_calls": [{"name": "propose_patch", "input": {"reason": "cited run", "ops": ops}}]},
            {"text": "done"}]


class CitingLoop:
    """Seeds ctx.sources like the `cite` tool would, then delegates to the real loop."""

    def __init__(self, inner, urls):
        self.inner, self.urls = inner, urls

    async def run(self, persona, inputs, ctx):
        if persona.id in self.urls:
            ctx.sources.append(Source(id=1, title="T", publisher="P", kind="docs", url=self.urls[persona.id]))
        return await self.inner.run(persona, inputs, ctx)


async def test_source_dedup_across_personas():
    scripts = offline_scripts()
    scripts["market"] = cited_script("market", "f-market-m")
    scripts["tech"] = cited_script("tech", "f-tech-t")
    urls = {"market": "https://example.com/a", "tech": "https://example.com/a/"}
    pipe, _, sink = build(ScriptedProvider(scripts),
                          loop_factory=lambda r, p: CitingLoop(AgentLoop(r, p), urls))
    res = await pipe.run(req(["intake", "market", "tech"]))
    assert res.ok and not res.rejected
    report = sink.bundle()["report"]
    assert len(report["sources"]) == 1
    sid = report["sources"][0]["id"]
    by_id = {f["id"]: f for f in report["findings"]}
    assert by_id["f-market-m"]["grounding"]["sourceIds"] == [sid]
    assert by_id["f-tech-t"]["grounding"]["sourceIds"] == [sid]


async def test_non_critical_failure_continues():
    pipe, bus, _ = build(ScriptedProvider(fail={"market"}))
    res = await pipe.run(req())
    assert res.ok and res.failed == ["market"]
    assert bus.events[-1]["type"] == "run.done" and bus.events[-1]["failed"] == ["market"]
    assert "ic" in res.results


async def test_intake_failure_stops():
    pipe, bus, _ = build(ScriptedProvider(fail={"intake"}))
    res = await pipe.run(req())
    assert not res.ok and res.error_code == "provider"  # ProviderError is provider-ish
    assert bus.events[-1]["type"] == "run.error" and bus.events[-1]["code"] == "provider"
    assert bus.events[-1]["message"] == "all personas in wave 1 failed"
    assert "secret-ish" not in bus.events[-1]["message"]
    started = {e["agentId"] for e in bus.events if e["type"] == "agent.started"}
    assert started == {"intake"}
    assert not bus.of_type("run.done")


async def test_budget_stops():
    budget = InMemoryBudget()
    budget.add("u1", 10)
    pipe, bus, _ = build(router=make_router(ScriptedProvider(), budget=budget, limit=1))
    res = await pipe.run(req())
    assert not res.ok and res.error_code == "budget"
    err = bus.of_type("run.error")
    assert len(err) == 1 and err[0]["code"] == "budget"
    assert not bus.of_type("run.done")


async def test_subset_and_unknown():
    pipe, bus, _ = build()
    res = await pipe.run(req(["market", "intake"]))
    assert res.ok and set(res.results) == {"intake", "market"}
    assert bus.events[0]["agents"] == ["intake", "market"]
    pipe2, bus2, _ = build()
    with pytest.raises(ValueError):
        await pipe2.run(req(["intake", "nope"]))
    assert bus2.events == []


async def test_unexpected_exception_published_and_reraised():
    class Boom:
        async def run(self, persona, inputs, ctx):
            raise KeyError("sk-ant-secret")

    pipe, bus, _ = build(loop_factory=lambda r, p: Boom())
    with pytest.raises(KeyError):
        await pipe.run(req())
    e = bus.of_type("run.error")[0]
    assert e["code"] == "internal" and e["message"] == "KeyError"


class FixedLoop:
    def __init__(self, fn):
        self.fn = fn

    async def run(self, persona, inputs, ctx):
        return await self.fn(persona, inputs, ctx)


async def test_no_provider_stops_with_clean_message():
    async def fn(persona, inputs, ctx):
        raise NoProviderAvailable("all providers failed: sk-ant-abcdefghijkl leaked")

    pipe, bus, _ = build(loop_factory=lambda r, p: FixedLoop(fn))
    res = await pipe.run(req())
    assert not res.ok and res.error_code == "provider"
    errs = bus.of_type("run.error")
    assert len(errs) == 1 and errs[0]["code"] == "provider"
    assert errs[0]["message"] == "no model provider available"
    assert "sk-ant" not in str(bus.events) and not bus.of_type("run.done")


async def test_all_wave_failed_non_provider_is_internal():
    async def fn(persona, inputs, ctx):
        return AgentResult(persona_id=persona.id, ok=False, error="ValueError: bad")

    pipe, bus, _ = build(loop_factory=lambda r, p: FixedLoop(fn))
    res = await pipe.run(req(["market", "tech"]))
    assert not res.ok and res.error_code == "internal"
    assert bus.events[-1]["message"] == "all personas in wave 1 failed"
    assert not bus.of_type("run.done")


async def test_partial_wave_failure_not_a_stop():
    pipe, _, _ = build(ScriptedProvider(fail={"market"}))
    res = await pipe.run(req(["intake", "market", "tech"]))
    assert res.ok and res.failed == ["market"]


async def test_ensure_idea_called_before_init_report():
    calls = []

    class Sink(BundleSink):
        async def ensure_idea(self, idea_id, raw):
            calls.append(("ensure", idea_id, raw))

        async def init_report(self, report):
            calls.append(("init",))
            return await super().init_report(report)

    sink = Sink()
    pipe = Pipeline(router=make_router(ScriptedProvider()), publisher=LocalBus(), sink=sink, tools=deps())
    assert (await pipe.run(req(["intake"]))).ok
    assert calls == [("ensure", "idea1", IDEA), ("init",)]


async def test_tool_context_gets_owns():
    seen = {}

    async def fn(persona, inputs, ctx):
        seen[persona.id] = ctx.owns
        return AgentResult(persona_id=persona.id, ok=True)

    pipe, _, _ = build(loop_factory=lambda r, p: FixedLoop(fn))
    await pipe.run(req(["market"]))
    assert seen["market"] == tuple(load_all()["market"].spec.owns)


def source_patch(pid, url):
    return ReportPatch.model_validate({
        "ideaId": "idea1", "baseVersion": 1, "author": {"kind": "persona", "id": pid}, "reason": "src",
        "ops": [{"op": "addSource", "source": {"id": 1, "title": "T", "publisher": "P", "kind": "docs",
                                               "url": url}}]})


async def test_empty_patch_after_rebase_is_skipped():
    async def fn(persona, inputs, ctx):
        return AgentResult(persona_id=persona.id, ok=True,
                           patches=[source_patch(persona.id, "https://example.com/a")])

    pipe, _, sink = build(loop_factory=lambda r, p: FixedLoop(fn))
    res = await pipe.run(req(["market", "tech"]))
    assert res.ok and not res.rejected
    assert res.version == 2 and len(sink.bundle()["patches"]) == 1
    assert [p["author"]["id"] for p in sink.bundle()["patches"]] == ["market"]


async def test_cancellation_publishes_run_error_and_reraises():
    async def fn(persona, inputs, ctx):
        await asyncio.sleep(30)

    pipe, bus, _ = build(loop_factory=lambda r, p: FixedLoop(fn))
    task = asyncio.ensure_future(pipe.run(req(["intake"])))
    await asyncio.sleep(0.05)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    e = bus.of_type("run.error")
    assert len(e) == 1 and e[0]["code"] == "internal" and e[0]["message"] == "cancelled"


async def test_short_idea_rejected_before_run_started():
    from mye_agents.orchestrator import Pipeline, RunRequest, ToolDeps
    from mye_kit.events import LocalBus

    bus = LocalBus()
    pipe = Pipeline(router=object(), publisher=bus, sink=object(), tools=ToolDeps(None, None, None, None))
    req = RunRequest(run_id="r1", idea_id="idea-1", user_id="u", raw_idea="too short", scenario={})
    import pytest

    with pytest.raises(ValueError, match="too short"):
        await pipe.run(req)
    assert bus.events == []


async def test_persona_that_files_nothing_is_failed_and_listed():
    scripts = offline_scripts()
    scripts["market"] = [{"text": "I researched but filed nothing."}]
    pipe, bus, _ = build(ScriptedProvider(scripts))
    res = await pipe.run(req())
    assert res.ok and res.failed == ["market"]
    assert res.results["market"].error == "no findings filed" and not res.results["market"].ok
    assert bus.events[-1]["type"] == "run.done" and bus.events[-1]["failed"] == ["market"]


async def test_persona_whose_patches_are_all_rejected_is_failed():
    class RejectingSink(BundleSink):
        async def apply(self, patch):
            if patch.author.id == "market":
                from types import SimpleNamespace
                return SimpleNamespace(ok=False, error="grounding rejected", version=0)
            return await super().apply(patch)

    bus, sink = LocalBus(), RejectingSink()
    pipe = Pipeline(router=make_router(ScriptedProvider()), publisher=bus, sink=sink, tools=deps())
    res = await pipe.run(req())
    assert res.ok and res.failed == ["market"]
    assert res.rejected == [{"persona": "market", "error": "grounding rejected"}]
    assert bus.events[-1]["failed"] == ["market"]
