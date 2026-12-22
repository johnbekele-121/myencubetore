"""Durable daily budget (reserve/reconcile), per-run usage rows, and costKnown on run.done."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta

import pytest
from mye_agents.agents_db import AgentsDb
from mye_agents.budget import RunUsageStore, SqliteBudget
from mye_agents.llm.config import ProviderConfig, Secret
from mye_agents.llm.types import ChatRequest, ChatResponse, Done, Message, TextBlock, Usage
from mye_agents.router import BudgetExceeded, NoProviderAvailable, Router
from test_orchestrator import ROUTING, ScriptedProvider, build, req

KEY = "sk-test-0000000000"


class Clock:
    def __init__(self, t: datetime) -> None:
        self.t = t

    def __call__(self) -> datetime:
        return self.t


class GatedProvider:
    """Every call waits on the gate, then reports `out` output tokens."""

    id = "g"

    def __init__(self, gate: asyncio.Event, out: int = 40) -> None:
        self.gate, self.out, self.calls = gate, out, 0

    async def stream(self, request, model):
        self.calls += 1
        await self.gate.wait()
        yield Done(ChatResponse([TextBlock("hi")], "end_turn", Usage(0, self.out), model))

    async def list_models(self):
        return []


def cfg() -> ProviderConfig:
    return ProviderConfig(id="g", protocol="openai", base_url="http://x", api_key=Secret(KEY),
                          models={"fast": "g-f", "standard": "g-s", "deep": "g-d"})


def router_for(provider, budget, limit, prices=None):
    routing = {**ROUTING, "budget": {"dailyTokensPerUser": limit}, "prices": prices or {}}
    return Router([cfg()], routing=routing, factory=lambda c: provider, budget=budget)


REQ = ChatRequest(system="", messages=[Message.user("q")], max_tokens=50)


def test_counter_survives_reopen(tmp_path):
    path = tmp_path / "agents.db"
    db = AgentsDb(path)
    b = SqliteBudget(db)
    b.add("u", 70)
    b.add("u", 30)
    b.add("other", 5)
    db.close()
    b2 = SqliteBudget(AgentsDb(path))
    assert b2.used("u") == 100 and b2.used("other") == 5 and b2.used("nobody") == 0


def test_day_rollover_and_prune():
    clock = Clock(datetime(2026, 12, 22, 23, 59, tzinfo=UTC))
    db = AgentsDb(":memory:")
    b = SqliteBudget(db, clock=clock)
    b.add("u", 10)
    clock.t += timedelta(minutes=2)  # next UTC day
    assert b.used("u") == 0
    b.add("u", 3)
    assert b.used("u") == 3
    db.execute("INSERT INTO budget_daily (user_id, day, tokens) VALUES ('u', '2026-01-01', 9)")
    SqliteBudget(db, clock=clock)  # construction prunes older than 31 days
    days = {r[0] for r in db.execute("SELECT day FROM budget_daily")}
    assert days == {"2026-12-22", "2026-12-23"}


def test_reserve_is_conditional_and_negative_add_clamps():
    b = SqliteBudget(AgentsDb(":memory:"))
    assert b.reserve("u", 60, 100) and b.used("u") == 60
    assert not b.reserve("u", 41, 100) and b.used("u") == 60
    assert b.reserve("u", 40, 100) and b.used("u") == 100
    b.add("u", -500)
    assert b.used("u") == 0


async def test_concurrent_reservations_never_exceed_limit(tmp_path):
    db = AgentsDb(tmp_path / "a.db")
    budget = SqliteBudget(db)
    gate = asyncio.Event()
    provider = GatedProvider(gate, out=40)
    n_ok = 10
    r = router_for(provider, budget, limit=n_ok * 50 + 10)  # room for 10 reservations of 50, not 11
    tasks = [asyncio.create_task(r.complete("fast", REQ, user_id="u", run_id=f"r{i}")) for i in range(25)]
    for _ in range(20):
        await asyncio.sleep(0)
    assert provider.calls == n_ok and budget.used("u") == n_ok * 50  # holders only; the rest rejected
    gate.set()
    results = await asyncio.gather(*tasks, return_exceptions=True)
    ok = [x for x in results if not isinstance(x, BaseException)]
    assert len(ok) == n_ok
    assert all(isinstance(x, BudgetExceeded) for x in results if isinstance(x, BaseException))
    assert budget.used("u") == n_ok * 40  # reconciled to actual usage, under the limit


async def test_reservation_released_on_failure():
    budget = SqliteBudget(AgentsDb(":memory:"))

    class Boom:
        id = "g"

        async def stream(self, request, model):
            raise RuntimeError("x")
            yield  # pragma: no cover

    r = router_for(Boom(), budget, limit=100)
    with pytest.raises(RuntimeError):
        await r.complete("fast", REQ, user_id="u", run_id="r")
    assert budget.used("u") == 0
    with pytest.raises(NoProviderAvailable):
        await Router([], routing=ROUTING, budget=budget).complete("fast", REQ, user_id="u", run_id="r")
    assert budget.used("u") == 0


async def test_limit_zero_is_unlimited():
    budget = SqliteBudget(AgentsDb(":memory:"))
    gate = asyncio.Event()
    gate.set()
    r = router_for(GatedProvider(gate, out=10_000), budget, limit=0)
    for i in range(3):
        await r.complete("fast", REQ, user_id="u", run_id=f"r{i}")
    assert budget.used("u") == 30_000


async def test_budget_exceeded_becomes_run_error_budget():
    budget = SqliteBudget(AgentsDb(":memory:"))
    budget.add("u1", 10)
    router = router_for(ScriptedProvider(), budget, limit=5)
    pipe, bus, _ = build(router=router)
    res = await pipe.run(req())
    assert not res.ok and res.error_code == "budget"
    assert [e["code"] for e in bus.of_type("run.error")] == ["budget"]
    assert not bus.of_type("run.done")


async def test_run_usage_rows_per_persona_and_unpriced_flag():
    db = AgentsDb(":memory:")
    store = RunUsageStore(db)
    router = Router(
        [ProviderConfig(id="fake", protocol="openai", base_url="http://fake", api_key=None,
                        models={"fast": "fake-model", "standard": "fake-model", "deep": "fake-model"})],
        routing=ROUTING, factory=lambda c: ScriptedProvider(), budget=SqliteBudget(db))
    pipe, bus, _ = build(router=router, usage_store=store)
    res = await pipe.run(req(["intake"]))
    assert res.ok
    rows = db.execute("SELECT persona, tokens_in, tokens_out, cost_usd, cost_known FROM run_usage "
                      "WHERE run_id = 'run1'")
    assert [r[0] for r in rows] == ["intake"]
    _persona, tin, tout, cost, known = rows[0]
    assert tin > 0 and tout > 0 and cost is None and known == 0  # unpriced model: NULL cost, not known
    done = bus.of_type("run.done")[0]
    assert done["costKnown"] is False and done["costUsd"] == 0.0
    assert router.run_usage("run1").calls == []  # forgotten after persisting
    u = store.usage_for_run("run1")  # still readable after the in-memory record was evicted
    assert u is not None and (u.tokens_in, u.tokens_out) == (tin, tout) and u.cost_known is False
    assert store.usage_for_run("nope") is None


async def test_priced_run_records_cost_known_true():
    db = AgentsDb(":memory:")
    routing = {**ROUTING, "prices": {"fake-model": {"in": 1.0, "out": 2.0}}}
    router = Router(
        [ProviderConfig(id="fake", protocol="openai", base_url="http://fake", api_key=None,
                        models={"fast": "fake-model", "standard": "fake-model", "deep": "fake-model"})],
        routing=routing, factory=lambda c: ScriptedProvider(), budget=SqliteBudget(db))
    pipe, bus, _ = build(router=router, usage_store=RunUsageStore(db))
    await pipe.run(req(["intake"]))
    row = db.execute("SELECT cost_usd, cost_known FROM run_usage")[0]
    assert row[0] > 0 and row[1] == 1
    assert bus.of_type("run.done")[0]["costKnown"] is True


async def test_run_done_carries_cost_in_fake_runs():
    pipe, bus, _ = build()
    res = await pipe.run(req(["intake"]))
    assert res.ok
    done = bus.of_type("run.done")[0]
    assert isinstance(done["costUsd"], float) and done["costKnown"] is False  # fake model has no price


async def test_run_with_zero_calls_has_cost_zero_and_known():
    class NoCalls:
        def run_usage(self, run_id):
            from mye_agents.router import RunUsage
            return RunUsage()

    pipe, bus, _ = build(router=NoCalls(), loop_factory=lambda router, pub: _NoopLoop())
    await pipe.run(req(["intake"]))
    done = bus.of_type("run.done")
    assert done and done[0]["costUsd"] == 0.0 and done[0]["costKnown"] is True


class _NoopLoop:
    async def run(self, persona, inputs, ctx):
        from mye_agents.agent import AgentResult
        return AgentResult(persona_id=persona.id, ok=True, dossier="d")


async def test_budget_error_and_usage_rows_never_contain_the_key():
    from mye_kit.redact import redact

    db = AgentsDb(":memory:")
    budget = SqliteBudget(db)
    budget.add("u", 1000)
    r = router_for(GatedProvider(asyncio.Event()), budget, limit=10)
    with pytest.raises(BudgetExceeded) as ei:
        await r.complete("fast", REQ, user_id="u", run_id="r")
    assert KEY not in str(ei.value) and KEY not in repr(cfg())
    assert KEY not in redact(f"upstream said {KEY}")
    assert not db.execute("SELECT 1 FROM run_usage WHERE persona LIKE ?", (f"%{KEY}%",))
