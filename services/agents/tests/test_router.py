import re
from pathlib import Path

import mye_agents
import pytest
from mye_agents.llm.config import ProviderConfig, Secret, load_routing
from mye_agents.llm.provider import AuthError, ProviderError, ProviderUnavailable, ThrottleError
from mye_agents.llm.types import ChatRequest, ChatResponse, Done, Message, TextBlock, TextDelta, Usage
from mye_agents.router import BudgetExceeded, InMemoryBudget, NoProviderAvailable, Router

ROUTING = load_routing()
KEY = "sk-test-0000000000"


def cfg(pid, models=None):
    if models is None:
        models = {"fast": f"{pid}-f", "standard": f"{pid}-s", "deep": f"{pid}-d"}
    return ProviderConfig(id=pid, protocol="openai", base_url="http://x", api_key=Secret(KEY), models=models)


def done(inp=10, out=5, model="m"):
    return Done(ChatResponse([TextBlock("hi")], "end_turn", Usage(inp, out), model))


class Fake:
    """script: list of items per call; an Exception is raised, a list of events is yielded.
    An item may be ("events_then_raise", events, exc)."""

    def __init__(self, pid, script):
        self.id, self.script, self.calls = pid, list(script), []

    async def stream(self, req, model):
        self.calls.append((req, model))
        item = self.script.pop(0)
        if isinstance(item, Exception):
            raise item
        if isinstance(item, tuple):
            for ev in item[1]:
                yield ev
            raise item[2]
        for ev in item:
            yield ev

    async def list_models(self):
        return []


def make(fakes, configs=None, routing=ROUTING, **kw):
    configs = configs or [cfg(f.id) for f in fakes]
    by = {f.id: f for f in fakes}
    sleeps: list[float] = []

    async def sleep(d):
        sleeps.append(d)

    r = Router(configs, routing=routing, factory=lambda c: by[c.id], sleep=sleep, **kw)
    return r, sleeps


def req(max_tokens=100_000):
    return ChatRequest(system="s", messages=[Message.user("q")], max_tokens=max_tokens)


async def run(r, tier="fast", rq=None, **kw):
    return await r.complete(tier, rq or req(), user_id="u", run_id="r1", **kw)


def test_candidates_order_and_unusable_models():
    r, _ = make([], [cfg("a"), cfg("b", {"fast": "", "standard": "VERIFY:x", "deep": "bd"}), cfg("c")])
    assert [(c.id, m) for c, m in r.candidates("fast")] == [("a", "a-f"), ("c", "c-f")]
    assert [(c.id, m) for c, m in r.candidates("deep")] == [("a", "a-d"), ("b", "bd"), ("c", "c-d")]


async def test_clamp_max_tokens_without_mutating():
    f = Fake("a", [[done()]])
    r, _ = make([f])
    rq = req(100_000)
    await run(r, "fast", rq)
    fast_cap = int(ROUTING["tiers"]["fast"]["maxTokens"])
    assert fast_cap < 100_000
    assert f.calls[0][0].max_tokens == fast_cap and f.calls[0][1] == "a-f"
    assert rq.max_tokens == 100_000
    f2 = Fake("a", [[done()]])
    r2, _ = make([f2])
    await run(r2, "deep", req(100))
    assert f2.calls[0][0].max_tokens == 100


async def test_provider_built_once_and_reused():
    built = []
    f = Fake("a", [[done()], [done()]])

    def factory(c):
        built.append(c.id)
        return f

    r = Router([cfg("a")], routing=ROUTING, factory=factory)
    await run(r)
    await run(r)
    assert built == ["a"]


async def test_throttle_retry_and_retry_after_honoured():
    f = Fake("a", [ThrottleError("slow", retry_after=2.0), ProviderUnavailable("down"), [done()]])
    r, sleeps = make([f])
    resp = await run(r)
    assert resp.text == "hi" and len(f.calls) == 3
    assert sleeps[0] == 2.0
    assert 0.5 * 2 * 0.8 <= sleeps[1] <= 8.0


async def test_retry_after_capped_and_backoff_capped():
    f = Fake("a", [ThrottleError("x", retry_after=999), [done()]])
    r, sleeps = make([f])
    await run(r)
    assert sleeps == [30.0]
    f = Fake("a", [ProviderUnavailable("x")] * 9 + [[done()]])
    r, sleeps = make([f], max_attempts_per_provider=10)
    await run(r)
    assert max(sleeps) <= 8.0


async def test_fallback_to_next_provider_after_exhausting_attempts():
    a = Fake("a", [ThrottleError("x")] * 3)
    b = Fake("b", [[done(model="b-f")]])
    r, sleeps = make([a, b])
    resp = await run(r)
    assert resp.model == "b-f" and len(a.calls) == 3 and len(sleeps) == 2
    assert r.run_usage("r1").calls[0].provider == "b"


async def test_auth_error_skips_immediately():
    a = Fake("a", [AuthError("bad key", status=401)])
    b = Fake("b", [[done()]])
    r, sleeps = make([a, b])
    await run(r)
    assert len(a.calls) == 1 and sleeps == []


async def test_all_exhausted_chains_last_error():
    a = Fake("a", [AuthError("nope")])
    b = Fake("b", [ProviderUnavailable("down")] * 3)
    r, _ = make([a, b])
    with pytest.raises(NoProviderAvailable) as ei:
        await run(r)
    assert isinstance(ei.value.__cause__, ProviderUnavailable)
    assert KEY not in str(ei.value)


async def test_plain_provider_error_propagates():
    a = Fake("a", [ProviderError("bad request", status=400)])
    b = Fake("b", [[done()]])
    r, _ = make([a, b])
    with pytest.raises(ProviderError):
        await run(r)
    assert not b.calls


async def test_no_midstream_retry():
    a = Fake("a", [("x", [TextDelta("par")], ThrottleError("late"))])
    b = Fake("b", [[done()]])
    r, sleeps = make([a, b])
    seen = []
    with pytest.raises(ThrottleError):
        async for ev in r.stream("fast", req(), user_id="u", run_id="r1"):
            seen.append(ev)
    assert seen == [TextDelta("par")] and len(a.calls) == 1 and not b.calls and sleeps == []


async def test_budget_exceeded_and_accumulates():
    routing = {**ROUTING, "budget": {"dailyTokensPerUser": 100}}
    budget = InMemoryBudget()
    f = Fake("a", [[done(60, 50)], [done()]])
    r, _ = make([f], routing=routing, budget=budget)
    await run(r, rq=req(50))  # reserves 50 <= 100, reconciles to the actual 110
    assert budget.used("u") == 110
    with pytest.raises(BudgetExceeded) as ei:
        await run(r, rq=req(50))
    assert ei.value.code == "budget" and len(f.calls) == 1
    # zero limit disables the check
    off = {**ROUTING, "budget": {"dailyTokensPerUser": 0}}
    r2, _ = make([Fake("a", [[done()]])], routing=off, budget=budget)
    await run(r2)


async def test_cost_known_unknown_and_forget():
    f = Fake("a", [[done(1_000_000, 1_000_000)]])
    routing = {**ROUTING, "prices": {"a-f": {"in": 1.0, "out": 5.0}}}
    r, _ = make([f], routing=routing)
    await run(r, agent_id="market")
    u = r.run_usage("r1")
    assert u.cost_usd == 6.0 and u.cost_known and u.calls[0].agent_id == "market"
    f2 = Fake("b", [[done(5, 5)]])
    r2, _ = make([f2], routing=routing)
    await run(r2)
    u2 = r2.run_usage("r1")
    assert u2.calls[0].cost_usd is None  # b-f has no price
    f3 = Fake("zz", [[done(5, 5)]])
    r3, _ = make([f3], routing={**ROUTING, "prices": {}})
    await run(r3)
    u3 = r3.run_usage("r1")
    assert u3.calls[0].cost_usd is None and not u3.cost_known and (u3.tokens_in, u3.tokens_out) == (5, 5)
    r3.forget("r1")
    assert r3.run_usage("r1").calls == []


async def test_no_candidates_message():
    r = Router([], routing=ROUTING)
    with pytest.raises(NoProviderAvailable) as ei:
        await run(r)
    m = str(ei.value)
    for v in ("ANTHROPIC_API_KEY", "OPENAI_API_KEY", "MYE_LLM_BASE_URL", "MYE_LLM_API_KEY", "MYE_LLM_MODEL"):
        assert v in m


def test_from_env_builds_candidates():
    r = Router.from_env({"ANTHROPIC_API_KEY": KEY, "OPENAI_API_KEY": KEY})
    assert [c.id for c, _ in r.candidates("standard")] == ["anthropic", "openai"]


def test_no_vendor_sdk_imports_in_src():
    pat = re.compile(r"^\s*(import|from)\s+(anthropic|openai|boto3|botocore)\b", re.M)
    src = Path(mye_agents.__file__).parent
    bad = [str(p) for p in src.rglob("*.py") if pat.search(p.read_text())]
    assert bad == []


async def test_404_provider_error_skips_to_next_candidate_other_errors_propagate():
    a = Fake("a", [ProviderError("no model", status=404)])
    b = Fake("b", [[done()]])
    r, _ = make([a, b])
    assert (await run(r)).text == "hi" and len(a.calls) == 1
    a = Fake("a", [ProviderError("bad request", status=400)])
    b = Fake("b", [[done()]])
    r, _ = make([a, b])
    with pytest.raises(ProviderError, match="bad request"):
        await run(r)
    assert not b.calls


async def test_call_deadline_exceeded_mid_stream_no_retry():
    now = [0.0]
    a = Fake("a", [[TextDelta("x"), TextDelta("y"), done()]])
    r, _ = make([a], call_deadline_s=10, clock=lambda: now[0])
    gen = r.stream("fast", req(), user_id="u", run_id="r1")
    assert isinstance(await gen.__anext__(), TextDelta)
    now[0] = 11.0
    with pytest.raises(ProviderUnavailable, match="call deadline exceeded"):
        await gen.__anext__()
    assert len(a.calls) == 1


async def test_call_records_capped_to_256_runs():
    f = Fake("a", [[done()] for _ in range(300)])
    r, _ = make([f])
    for i in range(300):
        await r.complete("fast", req(), user_id="u", run_id=f"r{i}")
    assert len(r._calls) == 256
    assert r.run_usage("r0").calls == [] and len(r.run_usage("r299").calls) == 1


def test_in_memory_budget_drops_other_days():
    b = InMemoryBudget()
    b._used[("u", "1999-01-01")] = 5
    b.add("u", 3)
    assert b.used("u") == 3 and list(b._used) == [("u", b._day())]


async def test_cost_is_upper_bound_on_total_input():
    routing = {**ROUTING, "prices": {"a-f": {"in": 1.0, "out": 2.0}}}
    resp = Done(ChatResponse([TextBlock("hi")], "end_turn", Usage(1000, 500, cache_read_tokens=900), "a-f"))
    f = Fake("a", [[resp]])
    r, _ = make([f], routing=routing)
    await run(r)
    u = r.run_usage("r1")
    assert u.cost_usd == round((1000 * 1.0 + 500 * 2.0) / 1e6, 6)


async def test_router_vets_destination_once_and_skips_refused_provider():
    vetted = []

    async def vet(url):
        vetted.append(url)
        if url == "http://bad":
            raise ValueError("refused")

    good, bad = Fake("good", [[done()], [done()]]), Fake("bad", [])
    cfgs = [cfg("bad"), cfg("good")]
    cfgs[0] = ProviderConfig(id="bad", protocol="openai", base_url="http://bad", api_key=Secret(KEY),
                             models={"fast": "m", "standard": "m", "deep": "m"})
    r, _ = make([bad, good], configs=cfgs, vet_destination=vet)
    await run(r)
    await run(r)
    assert vetted.count("http://x") == 1 and bad.calls == []
