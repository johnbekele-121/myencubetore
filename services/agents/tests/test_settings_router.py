from __future__ import annotations

import asyncio

from mye_agents.llm.config import ModelPrice, ProviderConfig, Secret, load_routing
from mye_agents.llm.types import ChatRequest, ChatResponse, Done, Message, TextBlock, Usage
from mye_agents.router import Router
from mye_kit.contracts import Limits, TierMap

ROUTING = {**load_routing(), "budget": {"dailyTokensPerUser": 0}}


def cfg(pid, models=None, prices=None, key="k"):
    return ProviderConfig(
        id=pid, protocol="openai", base_url=f"http://{pid}", api_key=Secret(key * 8),
        models=models or {"fast": f"{pid}-f", "standard": f"{pid}-s", "deep": f"{pid}-d"},
        prices=prices or {})


class Fake:
    def __init__(self, pid, gate=None):
        self.id, self.gate, self.models = pid, gate, []

    async def stream(self, req, model):
        self.models.append(model)
        if self.gate is not None:
            await self.gate.wait()
        yield Done(ChatResponse([TextBlock(self.id)], "end_turn", Usage(1_000_000, 0), model))

    async def list_models(self):
        return []


REQ = ChatRequest(system="", messages=[Message.user("hi")], max_tokens=10)


def tiers(std, fb=()):
    def r(p, m, f=()):
        return {"providerId": p, "model": m, "fallbacks": [{"providerId": a, "model": b} for a, b in f]}
    return TierMap.model_validate(
        {"fast": r(*std[:2]), "standard": r(std[0], std[1], fb), "deep": r(*std[:2])})


async def test_reconfigure_next_call_uses_new_provider_inflight_finishes_on_old():
    gate = asyncio.Event()
    fakes = {"aa": Fake("aa", gate), "bb": Fake("bb")}
    built: list[str] = []

    def factory(c):
        built.append(c.id)
        return fakes[c.id]

    r = Router([cfg("aa")], routing=ROUTING, factory=factory)
    inflight = asyncio.create_task(r.complete("standard", REQ, user_id="u", run_id="r1"))
    await asyncio.sleep(0)
    r.reconfigure([cfg("bb")], tiers=None, limits=None)
    resp = await r.complete("standard", REQ, user_id="u", run_id="r2")
    assert resp.text == "bb" and not inflight.done()
    gate.set()
    assert (await inflight).text == "aa"
    assert fakes["aa"].models == ["aa-s"] and fakes["bb"].models == ["bb-s"]


async def test_unchanged_config_keeps_instance_changed_config_rebuilds():
    built: list[str] = []

    def factory(c):
        built.append(c.base_url)
        return Fake(c.id)

    r = Router([cfg("aa")], routing=ROUTING, factory=factory)
    await r.complete("fast", REQ, user_id="u", run_id="1")
    r.reconfigure([cfg("aa")], tiers=None, limits=None)
    await r.complete("fast", REQ, user_id="u", run_id="2")
    assert built == ["http://aa"]
    import dataclasses
    r.reconfigure([dataclasses.replace(cfg("aa"), base_url="http://aa2")], tiers=None, limits=None)
    await r.complete("fast", REQ, user_id="u", run_id="3")
    assert built == ["http://aa", "http://aa2"]


def test_saved_tier_map_orders_primary_and_fallbacks():
    r = Router([cfg("aa"), cfg("bb"), cfg("cc")], routing=ROUTING, factory=lambda c: Fake(c.id))
    assert [c.id for c, _ in r.candidates("standard")] == ["aa", "bb", "cc"]  # config order
    saved = tiers(("cc", "big"), [("aa", "x"), ("ghost", "y")])
    r.reconfigure([cfg("aa"), cfg("bb"), cfg("cc")], tiers=saved, limits=None)
    assert [(c.id, m) for c, m in r.candidates("standard")] == [("cc", "big"), ("aa", "x")]
    r.reconfigure([cfg("aa")], tiers=None, limits=None)
    assert [c.id for c, _ in r.candidates("standard")] == ["aa"]


async def test_saved_tier_fallback_used_on_failure():
    from mye_agents.llm.provider import ProviderError

    class Bad(Fake):
        async def stream(self, req, model):
            raise ProviderError("nope", status=404)
            yield

    fakes = {"aa": Bad("aa"), "bb": Fake("bb")}
    r = Router([cfg("aa"), cfg("bb")], routing=ROUTING, factory=lambda c: fakes[c.id])
    r.reconfigure([cfg("aa"), cfg("bb")], tiers=tiers(("aa", "m"), [("bb", "m2")]), limits=None)
    assert (await r.complete("standard", REQ, user_id="u", run_id="r")).text == "bb"


async def test_model_info_prices_used_and_unknown_cost():
    r = Router([], routing=ROUTING, factory=lambda c: Fake(c.id))
    priced = cfg("aa", prices={"aa-s": ModelPrice(2.0, 4.0)})
    r.reconfigure([priced, cfg("bb")], tiers=None, limits=None)
    await r.complete("standard", REQ, user_id="u", run_id="p")
    u = r.run_usage("p")
    assert u.cost_known and u.cost_usd == 2.0
    r.reconfigure([cfg("bb")], tiers=None, limits=None)  # b-s: not priced anywhere
    await r.complete("standard", REQ, user_id="u", run_id="q")
    assert r.run_usage("q").cost_known is False
    # routing.yaml fallback
    r.reconfigure([cfg("cc", models={"fast": "claude-sonnet-5-5", "standard": "", "deep": ""})],
                  tiers=None, limits=None)
    await r.complete("fast", REQ, user_id="u", run_id="s")
    assert r.run_usage("s").cost_known and r.run_usage("s").cost_usd == 3.0


async def test_limits_feed_daily_budget():
    import pytest
    from mye_agents.router import BudgetExceeded

    r = Router([cfg("aa")], routing={"budget": {"dailyTokensPerUser": 0}, "tiers": {}},
               factory=lambda c: Fake(c.id))
    r.reconfigure([cfg("aa")], tiers=None, limits=Limits(daily_token_budget=500))
    await r.complete("fast", REQ, user_id="u", run_id="1")  # 1M tokens used afterwards
    with pytest.raises(BudgetExceeded):
        await r.complete("fast", REQ, user_id="u", run_id="2")
    r.reconfigure([cfg("aa")], tiers=None, limits=Limits(daily_token_budget=0))
    await r.complete("fast", REQ, user_id="u", run_id="3")


async def test_tier_without_usable_model_names_the_tier():
    import pytest
    from mye_agents.llm.types import ChatRequest, Message
    from mye_agents.router import NoProviderAvailable, Router
    from mye_kit.contracts import ProviderWrite
    from settings_fakes import make_service, provider_body

    svc = make_service()
    svc.upsert_provider("u", ProviderWrite.model_validate(provider_body("aa")), create=True)  # no models
    providers, tiers, limits = svc.router_config("u")
    router = Router([], routing=svc.routing)
    router.reconfigure(providers, tiers=tiers, limits=limits)
    req = ChatRequest(system="", messages=[Message.user("hi")])
    with pytest.raises(NoProviderAvailable, match="tier 'deep'"):
        async for _ in router.stream("deep", req, user_id="u", run_id="r"):
            pass


def test_lazy_resolve_does_not_register_secrets():
    from mye_kit import redact as redact_mod
    from mye_kit.contracts import ProviderWrite
    from settings_fakes import KEY, make_service, provider_body

    svc = make_service()
    svc.upsert_provider("u", ProviderWrite.model_validate(provider_body("aa", apiKey=KEY)), create=True)
    redact_mod._SECRETS.discard(KEY)
    svc.provider_configs("u")[0].api_key.reveal()
    assert KEY not in redact_mod._SECRETS  # the vault owns registration
