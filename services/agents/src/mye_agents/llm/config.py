"""Provider configuration and environment autodetection.

Phase 1: configs come from the environment (+ defaults in routing.yaml). Phase 3 adds saved settings,
which take precedence. Keys are wrapped in `Secret` so they never leak through repr/str/logging.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any

from .types import Tier, ToolMode, WireProtocol


class Secret:
    """Holds a credential. `repr`/`str` show only the last 4 characters; use `.reveal()` at the HTTP edge."""

    __slots__ = ("_value",)

    def __init__(self, value: str) -> None:
        self._value = value

    def reveal(self) -> str:
        return self._value

    @property
    def last4(self) -> str:
        return self._value[-4:] if len(self._value) >= 8 else ""

    def __repr__(self) -> str:
        return f"Secret('…{self.last4}')"

    __str__ = __repr__

    def __eq__(self, other: object) -> bool:
        return isinstance(other, Secret) and other._value == self._value

    def __hash__(self) -> int:
        return hash(self._value)

    def __bool__(self) -> bool:
        return bool(self._value)


@dataclass(frozen=True)
class ModelPrice:
    """USD per million tokens. Used for cost display only; the engines own report arithmetic."""

    input: float
    output: float


@dataclass(frozen=True)
class ProviderConfig:
    id: str  # unique name, e.g. "anthropic", "openai", "proxy"
    protocol: WireProtocol
    base_url: str  # without trailing slash; OpenAI-style URLs include /v1
    api_key: Secret | None
    models: Mapping[Tier, str]  # tier -> model id ("" or "VERIFY:..." = unavailable)
    tool_mode: ToolMode = "auto"  # auto = native in phase 1; phase 3 probes capabilities
    headers: Mapping[str, str] = field(default_factory=dict)  # extra non-secret headers
    # OpenAI protocol only: "max_completion_tokens" for api.openai.com, "max_tokens" for most proxies.
    max_tokens_param: str = "max_tokens"
    timeout_s: float = 120.0

    def model_for(self, tier: Tier) -> str | None:
        m = self.models.get(tier, "")
        return None if not m or m.startswith("VERIFY:") else m


def load_routing(path: str | None = None) -> dict[str, Any]:
    """Parse routing.yaml (provider defaults, tier limits, prices, budget). Implemented in WP3a."""
    raise NotImplementedError


def from_env(env: Mapping[str, str], routing: Mapping[str, Any]) -> list[ProviderConfig]:
    """Autodetect providers from environment variables, in this order (first match per id wins):

    1. ANTHROPIC_API_KEY [+ ANTHROPIC_BASE_URL]                       -> id "anthropic", protocol anthropic
    2. OPENAI_API_KEY [+ OPENAI_BASE_URL]                             -> id "openai", protocol openai
    3. MYE_LLM_BASE_URL + MYE_LLM_API_KEY + MYE_LLM_PROTOCOL           -> id "proxy"
       models from MYE_LLM_MODEL_FAST / _STANDARD / _DEEP, or MYE_LLM_MODEL for every tier (required).
       MYE_LLM_TOOL_MODE optional (auto|native|json).
    Defaults (base URLs, per-tier model ids) come from `routing["defaults"][<id>]`.
    Implemented in WP3a.
    """
    raise NotImplementedError


def prices(routing: Mapping[str, Any]) -> dict[str, ModelPrice]:
    """model id -> price from routing.yaml `prices`. Implemented in WP3a."""
    raise NotImplementedError
