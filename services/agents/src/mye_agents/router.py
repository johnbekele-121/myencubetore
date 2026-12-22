"""Async, model-agnostic router: tier -> [(provider, model)] with backoff, fallback, budget and cost.

Providers come from `llm.config.from_env` (env vars + routing.yaml defaults). No vendor SDKs; the
only network code lives in the `llm/` adapters. Keys stay inside `Secret` and are never logged.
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
from typing import Any, Protocol

from .llm.config import ModelPrice as ModelPrice
from .llm.config import ProviderConfig, from_env, load_routing, prices
from .llm.factory import build_provider
from .llm.provider import AuthError, Provider, ProviderError, ProviderUnavailable, ThrottleError
from .llm.types import ChatRequest, ChatResponse, Done, StreamEvent, Tier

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
        self._used[(user_id, today)] += tokens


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


class Router:
    def __init__(
        self,
        providers: list[ProviderConfig],
        *,
        routing: Mapping[str, Any],
        budget: TokenBudget | None = None,
        factory: Callable[[ProviderConfig], Provider] = build_provider,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
        max_attempts_per_provider: int = 3,
        call_deadline_s: float = 300.0,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._deadline_s = call_deadline_s
        self._clock = clock
        self._configs = list(providers)
        self._routing = routing
        self._budget = budget if budget is not None else InMemoryBudget()
        self._factory = factory
        self._sleep = sleep
        self._max_attempts = max(1, max_attempts_per_provider)
        self._prices = prices(routing)
        self._instances: dict[str, Provider] = {}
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

    # ---------- selection ----------
    def candidates(self, tier: Tier) -> list[tuple[ProviderConfig, str]]:
        out: list[tuple[ProviderConfig, str]] = []
        for cfg in self._configs:
            model = cfg.model_for(tier)
            if model:
                out.append((cfg, model))
        return out

    def _provider(self, cfg: ProviderConfig) -> Provider:
        p = self._instances.get(cfg.id)
        if p is None:
            p = self._instances[cfg.id] = self._factory(cfg)
        return p

    def _tier_max(self, tier: Tier) -> int | None:
        v = (self._routing.get("tiers") or {}).get(tier, {}).get("maxTokens")
        return int(v) if v else None

    def _limit(self) -> int:
        return int((self._routing.get("budget") or {}).get("dailyTokensPerUser", 0) or 0)

    # ---------- calls ----------
    async def stream(
        self, tier: Tier, req: ChatRequest, *, user_id: str, run_id: str, agent_id: str = ""
    ) -> AsyncIterator[StreamEvent]:
        limit = self._limit()
        if limit > 0 and self._budget.used(user_id) >= limit:
            raise BudgetExceeded(f"daily token budget of {limit} reached")
        cands = self.candidates(tier)
        if not cands:
            raise NoProviderAvailable(NO_PROVIDER_HINT)
        cap = self._tier_max(tier)
        if cap is not None and req.max_tokens > cap:
            req = dataclasses.replace(req, max_tokens=cap)

        t0 = self._clock()
        last: Exception | None = None
        for cfg, model in cands:
            provider = self._provider(cfg)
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
                            self._record(cfg, model, ev.response, user_id, run_id, agent_id)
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
    def _record(
        self, cfg: ProviderConfig, model: str, resp: ChatResponse, user_id: str, run_id: str, agent_id: str
    ) -> None:
        u = resp.usage
        price = self._prices.get(model)
        cost = None
        if price is not None:
            # Upper bound: input_tokens is total prompt tokens, billed here at the full input price even
            # though cached tokens usually cost less.
            cost = (u.input_tokens * price.input + u.output_tokens * price.output) / 1_000_000
        self._budget.add(user_id, u.total)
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
            cost_usd=round(sum(known), 6),
            cost_known=len(known) == len(calls),
            calls=calls,
        )

    def forget(self, run_id: str) -> None:
        self._calls.pop(run_id, None)
