"""Async, model-agnostic router: tier -> [(provider, model)] with backoff, fallback, budget and cost.

Providers come from `llm.config.from_env` (env vars + routing.yaml defaults) or, at runtime, from saved
settings via `Router.reconfigure` (atomic swap; in-flight calls finish on the snapshot they started with).
No vendor SDKs; the only network code lives in the `llm/` adapters. Keys stay inside `Secret`.
"""

from __future__ import annotations

import asyncio
import dataclasses
import os
import random
import time
from collections import defaultdict
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any, Protocol

from .llm.config import ModelPrice as ModelPrice
from .llm.config import ProviderConfig, from_env, load_routing, prices
from .llm.factory import build_provider
from .llm.provider import AuthError, Provider, ProviderError, ProviderUnavailable, ThrottleError
from .llm.types import ChatRequest, ChatResponse, Done, StreamEvent, Tier

if TYPE_CHECKING:
    from mye_kit.contracts import Limits, TierMap

NO_PROVIDER_HINT = (
    "no LLM provider configured: set ANTHROPIC_API_KEY, or OPENAI_API_KEY, "
    "or MYE_LLM_BASE_URL + MYE_LLM_API_KEY + MYE_LLM_MODEL"
)


class BudgetExceeded(RuntimeError):
    code = "budget"


class NoProviderAvailable(RuntimeError):
    code = "provider"


class TokenBudget(Protocol):
    def used(self, user_id: str) -> int: ...
    def add(self, user_id: str, tokens: int) -> None: ...
    def reserve(self, user_id: str, tokens: int, limit: int) -> bool:
        """Atomically add `tokens` iff the new total stays <= limit."""
        ...


class InMemoryBudget:
    """Per-user, per-UTC-day counter."""

    def __init__(self) -> None:
        self._used: dict[tuple[str, str], int] = defaultdict(int)

    @staticmethod
    def _day() -> str:
        return datetime.now(UTC).strftime("%Y-%m-%d")

    def _prune(self, today: str) -> None:
        for k in [k for k in self._used if k[1] != today]:
            del self._used[k]

    def used(self, user_id: str) -> int:
        today = self._day()
        self._prune(today)
        return self._used.get((user_id, today), 0)

    def add(self, user_id: str, tokens: int) -> None:
        today = self._day()
        self._prune(today)
        self._used[(user_id, today)] = max(self._used[(user_id, today)] + tokens, 0)

    def reserve(self, user_id: str, tokens: int, limit: int) -> bool:
        if self.used(user_id) + tokens > limit:  # no await between check and add: atomic on the loop
            return False
        self.add(user_id, tokens)
        return True


@dataclass
class CallRecord:
    provider: str
    model: str
    tokens_in: int
    tokens_out: int
    cost_usd: float | None
    agent_id: str = ""


@dataclass
class RunUsage:
    tokens_in: int = 0
    tokens_out: int = 0
    cost_usd: float = 0.0
    cost_known: bool = True
    calls: list[CallRecord] = field(default_factory=list)


def _backoff(attempt: int, retry_after: float | None) -> float:
    if retry_after is not None:
        return min(max(retry_after, 0.0), 30.0)
    base = 0.5 * 2**attempt
    return min(base * random.uniform(0.8, 1.2), 8.0)  # noqa: S311


MAX_TRACKED_RUNS = 256


@dataclass(frozen=True)
class _Snapshot:
    """Everything a call needs, swapped as one object so a call never sees a half-applied change."""

    configs: tuple[ProviderConfig, ...]
    by_id: Mapping[str, ProviderConfig]
    tiers: TierMap | None
    prices: Mapping[str, ModelPrice]  # routing.yaml fallback prices by model id
    limit: int
    instances: dict[str, tuple[ProviderConfig, Provider]] = field(default_factory=dict)


class Router:
    def __init__(
        self,
        providers: list[ProviderConfig],
        *,
        routing: Mapping[str, Any],
        budget: TokenBudget | None = None,
        factory: Callable[[ProviderConfig], Provider] = build_provider,
        vet_destination: Callable[[str], Awaitable[None]] | None = None,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
        max_attempts_per_provider: int = 3,
        call_deadline_s: float = 300.0,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._deadline_s = call_deadline_s
        self._clock = clock
        self._routing = routing
        self._budget = budget if budget is not None else InMemoryBudget()
        self._factory = factory
        self._vet = vet_destination
        self._sleep = sleep
        self._max_attempts = max(1, max_attempts_per_provider)
        self._snap = self._snapshot(list(providers), None, None, {})
        self._calls: dict[str, list[CallRecord]] = defaultdict(list)

    @classmethod
    def from_env(
        cls,
        env: Mapping[str, str] | None = None,
        *,
        routing: Mapping[str, Any] | None = None,
        budget: TokenBudget | None = None,
        **kw: Any,
    ) -> Router:
        routing = routing if routing is not None else load_routing()
        env = env if env is not None else os.environ
        return cls(from_env(env, routing), routing=routing, budget=budget, **kw)

    # ---------- configuration ----------
    def _snapshot(
        self, providers: list[ProviderConfig], tiers: TierMap | None, limits: Limits | None,
        instances: dict[str, tuple[ProviderConfig, Provider]],
    ) -> _Snapshot:
        by_id = {c.id: c for c in providers}
        limit = limits.daily_token_budget if limits is not None else int(
            (self._routing.get("budget") or {}).get("dailyTokensPerUser", 0) or 0)
        return _Snapshot(tuple(providers), by_id, tiers, prices(self._routing), limit, instances)

    def reconfigure(
        self, providers: list[ProviderConfig], *, tiers: TierMap | None = None, limits: Limits | None = None
    ) -> None:
        """Swap provider configs, saved tier map and limits for new calls. Provider instances whose config is
        unchanged are kept; changed or removed ones are dropped (the shared HTTP client is reused by the
        factory). Calls already running keep the snapshot they started with."""
        old = self._snap.instances
        by_id = {c.id: c for c in providers}
        keep = {pid: (c, p) for pid, (c, p) in list(old.items()) if by_id.get(pid) == c}
        self._snap = self._snapshot(list(providers), tiers, limits, keep)

    @property
    def _configs(self) -> list[ProviderConfig]:
        return list(self._snap.configs)

    # ---------- selection ----------
    @staticmethod
    def _candidates(snap: _Snapshot, tier: Tier) -> list[tuple[ProviderConfig, str]]:
        out: list[tuple[ProviderConfig, str]] = []
        if snap.tiers is not None:
            route = getattr(snap.tiers, tier)
            chain = [(route.provider_id, route.model), *((f.provider_id, f.model) for f in route.fallbacks)]
            for pid, model in chain:
                cfg = snap.by_id.get(pid)
                if cfg is not None and (cfg, model) not in out:
                    out.append((cfg, model))
            return out
        for cfg in snap.configs:
            model = cfg.model_for(tier)
            if model:
                out.append((cfg, model))
        return out

    def candidates(self, tier: Tier) -> list[tuple[ProviderConfig, str]]:
        return self._candidates(self._snap, tier)

    def _provider(self, snap: _Snapshot, cfg: ProviderConfig) -> Provider:
        hit = snap.instances.get(cfg.id)
        if hit is not None and hit[0] == cfg:
            return hit[1]
        p = self._factory(cfg)
        snap.instances[cfg.id] = (cfg, p)
        return p

    def _tier_max(self, tier: Tier) -> int | None:
        v = (self._routing.get("tiers") or {}).get(tier, {}).get("maxTokens")
        return int(v) if v else None

    def _limit(self) -> int:
        return self._snap.limit

    # ---------- budget for spend outside the router (native web search) ----------
    def check_budget(self, user_id: str) -> None:
        """Raise BudgetExceeded when the user's daily token budget is already spent."""
        limit = self._limit()
        if limit > 0 and self._budget.used(user_id) >= limit:
            raise BudgetExceeded(f"daily token budget of {limit} reached")

    def charge(self, user_id: str, tokens: int) -> None:
        """Count tokens spent outside the router against the same daily budget."""
        if tokens > 0:
            self._budget.add(user_id, tokens)

    # ---------- calls ----------
    async def stream(
        self, tier: Tier, req: ChatRequest, *, user_id: str, run_id: str, agent_id: str = ""
    ) -> AsyncIterator[StreamEvent]:
        snap = self._snap  # one snapshot for the whole call
        limit = snap.limit
        cands = self._candidates(snap, tier)
        if not cands:
            if not snap.configs:
                raise NoProviderAvailable(NO_PROVIDER_HINT)
            raise NoProviderAvailable(
                f"no usable provider or model for tier {tier!r}: open Settings and assign a provider "
                "and model to this tier")
        cap = self._tier_max(tier)
        if cap is not None and req.max_tokens > cap:
            req = dataclasses.replace(req, max_tokens=cap)
        # Reserve the call's max output tokens atomically (limit 0 = unlimited); reconciled in _record.
        held = req.max_tokens if limit > 0 else 0
        if held and not self._budget.reserve(user_id, held, limit):
            raise BudgetExceeded(f"daily token budget of {limit} reached")
        try:
            async for ev in self._attempts(snap, tier, req, cands, user_id, run_id, agent_id, held):
                if isinstance(ev, Done):
                    held = 0  # _record settled the reservation
                yield ev
        finally:
            if held:  # call failed or was closed before Done: give the reservation back
                self._budget.add(user_id, -held)

    async def _attempts(
        self, snap: _Snapshot, tier: Tier, req: ChatRequest, cands: list[tuple[ProviderConfig, str]],
        user_id: str, run_id: str, agent_id: str, held: int,
    ) -> AsyncIterator[StreamEvent]:
        t0 = self._clock()
        last: Exception | None = None
        for cfg, model in cands:
            hit = snap.instances.get(cfg.id)
            if self._vet is not None and (hit is None or hit[0] != cfg):
                try:  # first use of this provider config: refuse link-local/metadata destinations
                    await self._vet(cfg.base_url)
                except Exception:
                    last = ProviderError(f"provider {cfg.id}: base URL destination refused")
                    continue
            provider = self._provider(snap, cfg)
            for attempt in range(self._max_attempts):
                started = False
                if self._clock() - t0 > self._deadline_s:
                    raise ProviderUnavailable("call deadline exceeded")
                try:
                    async for ev in provider.stream(req, model):
                        started = True
                        if self._clock() - t0 > self._deadline_s:
                            raise ProviderUnavailable("call deadline exceeded")
                        if isinstance(ev, Done):
                            self._record(snap, cfg, model, ev.response, user_id, run_id, agent_id, held)
                        yield ev
                    return
                except AuthError as e:
                    if started:
                        raise
                    last = e
                    break
                except ProviderError as e:
                    # unknown model (404): try the next candidate; anything else is not retryable here
                    if isinstance(e, ThrottleError | ProviderUnavailable):
                        if started:
                            raise
                        last = e
                        if attempt + 1 < self._max_attempts:
                            await self._sleep(_backoff(attempt, getattr(e, "retry_after", None)))
                        continue
                    if started or e.status != 404:
                        raise
                    last = e
                    break
        raise NoProviderAvailable(f"all providers failed for tier {tier!r}: {type(last).__name__}") from last

    async def complete(
        self, tier: Tier, req: ChatRequest, *, user_id: str, run_id: str, agent_id: str = ""
    ) -> ChatResponse:
        async for ev in self.stream(tier, req, user_id=user_id, run_id=run_id, agent_id=agent_id):
            if isinstance(ev, Done):
                return ev.response
        raise NoProviderAvailable("stream ended without a Done event")

    # ---------- accounting ----------
    @staticmethod
    def _price(snap: _Snapshot, cfg: ProviderConfig, model: str) -> ModelPrice | None:
        """Per-model price: provider's own (ModelInfo) first, then routing.yaml; None = cost unknown."""
        return cfg.prices.get(model) or snap.prices.get(model)

    def _record(
        self, snap: _Snapshot, cfg: ProviderConfig, model: str, resp: ChatResponse, user_id: str, run_id: str,
        agent_id: str, reserved: int = 0,
    ) -> None:
        u = resp.usage
        price = self._price(snap, cfg, model)
        cost = None
        if price is not None:
            # Upper bound: input_tokens is total prompt tokens, billed here at the full input price even
            # though cached tokens usually cost less.
            cost = (u.input_tokens * price.input + u.output_tokens * price.output) / 1_000_000
        self._budget.add(user_id, u.total - reserved)
        if run_id not in self._calls:
            while len(self._calls) >= MAX_TRACKED_RUNS:
                del self._calls[next(iter(self._calls))]  # drop the oldest run
        self._calls[run_id].append(CallRecord(cfg.id, model, u.input_tokens, u.output_tokens, cost, agent_id))

    def run_usage(self, run_id: str) -> RunUsage:
        calls = list(self._calls.get(run_id, []))
        known = [c.cost_usd for c in calls if c.cost_usd is not None]
        return RunUsage(
            tokens_in=sum(c.tokens_in for c in calls),
            tokens_out=sum(c.tokens_out for c in calls),
            cost_usd=float(round(sum(known), 6)),
            cost_known=len(known) == len(calls),
            calls=calls,
        )

    def forget(self, run_id: str) -> None:
        self._calls.pop(run_id, None)
