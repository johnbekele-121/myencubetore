"""Model router: tier -> (BYOK | providers in routing.yaml order), with throttle fallback,
per-user daily token budget and per-call cost accounting.

Clients are anything exposing `.messages.create(**kwargs)` (anthropic.Anthropic, anthropic.AnthropicBedrock,
or a test fake). Model ids prefixed "VERIFY:" are unconfirmed and skipped.
"""

from __future__ import annotations

import os
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Protocol

import yaml

from . import SERVICE_ROOT
from .byok import ByokVault

Tier = str


class BudgetExceeded(RuntimeError):
    code = "budget"


class NoProviderAvailable(RuntimeError):
    code = "provider"


class ClientFactory(Protocol):
    def anthropic(self, api_key: str | None) -> Any: ...
    def bedrock(self, region: str) -> Any: ...


class SdkClientFactory:
    def anthropic(self, api_key: str | None) -> Any:
        import anthropic

        return anthropic.Anthropic(api_key=api_key) if api_key else anthropic.Anthropic()

    def bedrock(self, region: str) -> Any:
        import anthropic

        return anthropic.AnthropicBedrock(aws_region=region)


class TokenBudget(Protocol):
    def used(self, user_id: str) -> int: ...
    def add(self, user_id: str, tokens: int) -> None: ...


class InMemoryBudget:
    """Per-user, per-UTC-day counter. Production: DynamoDB atomic counter (USER#u / BUDGET#yyyy-mm-dd)."""

    def __init__(self) -> None:
        self._used: dict[tuple[str, str], int] = defaultdict(int)

    @staticmethod
    def _day() -> str:
        return datetime.now(UTC).strftime("%Y-%m-%d")

    def used(self, user_id: str) -> int:
        return self._used[(user_id, self._day())]

    def add(self, user_id: str, tokens: int) -> None:
        self._used[(user_id, self._day())] += tokens


@dataclass
class CallRecord:
    provider: str
    model: str
    byok: bool
    tokens_in: int
    tokens_out: int
    cost_usd: float


@dataclass
class Usage:
    calls: list[CallRecord] = field(default_factory=list)

    @property
    def tokens_in(self) -> int:
        return sum(c.tokens_in for c in self.calls)

    @property
    def tokens_out(self) -> int:
        return sum(c.tokens_out for c in self.calls)

    @property
    def cost_usd(self) -> float:
        return round(sum(c.cost_usd for c in self.calls), 6)


def is_throttle(exc: Exception) -> bool:
    status = getattr(exc, "status_code", None) or getattr(getattr(exc, "response", None), "status_code", None)
    if status in (429, 529):
        return True
    name = type(exc).__name__
    code = str(getattr(exc, "response", {}).get("Error", {}).get("Code", "")) if isinstance(
        getattr(exc, "response", None), dict) else ""
    return any(k in name or k in code for k in ("RateLimit", "Throttl", "Overloaded", "TooManyRequests"))


def load_config(path: Path | None = None) -> dict[str, Any]:
    path = path or Path(os.environ.get("MYE_ROUTING", SERVICE_ROOT / "routing.yaml"))
    return yaml.safe_load(path.read_text())


class Router:
    def __init__(self, config: dict[str, Any], factory: ClientFactory, budget: TokenBudget,
                 vault: ByokVault | None = None, region: str | None = None) -> None:
        self.cfg, self.factory, self.budget, self.vault = config, factory, budget, vault
        self.region = region or os.environ.get("MYE_REGION", "eu-central-1")
        self.usage: dict[str, Usage] = defaultdict(Usage)  # keyed by run id

    def _price(self, model: str, tin: int, tout: int) -> float:
        p = self.cfg.get("prices", {}).get(model)
        return 0.0 if not p else (tin * p["in"] + tout * p["out"]) / 1_000_000

    def candidates(self, tier: Tier, user_id: str) -> list[tuple[str, str, Any, bool]]:
        """[(provider, model, client, byok)] in try order."""
        out: list[tuple[str, str, Any, bool]] = []
        models = self.cfg["models"]
        if self.vault is not None:
            key = self.vault.load(user_id, "anthropic")
            if key:
                out.append(("anthropic", models["anthropic"][tier], self.factory.anthropic(key), True))
        for prov in self.cfg["tiers"][tier]["providers"]:
            model = models.get(prov, {}).get(tier, "")
            if not model or model.startswith("VERIFY:"):
                continue
            client = self.factory.bedrock(self.region) if prov == "bedrock" else self.factory.anthropic(None)
            out.append((prov, model, client, False))
        return out

    def create(self, tier: Tier, user_id: str, run_id: str, **kwargs: Any) -> Any:
        limit = int(self.cfg.get("budget", {}).get("dailyTokensPerUser", 0))
        if limit and self.budget.used(user_id) >= limit:
            raise BudgetExceeded(f"daily token budget of {limit} reached")
        kwargs.setdefault("max_tokens", self.cfg["tiers"][tier].get("maxTokens", 4096))
        cands = self.candidates(tier, user_id)
        if not cands:
            raise NoProviderAvailable(f"no configured provider for tier {tier!r}")
        last: Exception | None = None
        for prov, model, client, byok in cands:
            try:
                resp = client.messages.create(model=model, **kwargs)
            except Exception as e:
                if is_throttle(e):
                    last = e
                    continue
                raise
            u = getattr(resp, "usage", None)
            tin, tout = int(getattr(u, "input_tokens", 0) or 0), int(getattr(u, "output_tokens", 0) or 0)
            self.budget.add(user_id, tin + tout)
            self.usage[run_id].calls.append(
                CallRecord(prov, model, byok, tin, tout, self._price(model, tin, tout)))
            return resp
        raise NoProviderAvailable(f"all providers throttled for tier {tier!r}") from last
