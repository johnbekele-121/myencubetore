"""Provider configuration and environment autodetection.

Phase 1: configs come from the environment (+ defaults in routing.yaml). Phase 3 adds saved settings,
which take precedence. Keys are wrapped in `Secret` so they never leak through repr/str/logging.
"""

from __future__ import annotations

import os
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any

from .types import TIERS, Tier, ToolMode, WireProtocol


class Secret:
    """Holds a credential. `repr`/`str` show only the last 4 characters; use `.reveal()` at the HTTP edge."""

    __slots__ = ("_value",)

    def __init__(self, value: str) -> None:
        self._value = value
        from mye_kit.redact import register_secret

        register_secret(value)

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
    # per-model prices (ModelInfo.priceIn/priceOut of a saved provider); routing.yaml is the fallback
    prices: Mapping[str, ModelPrice] = field(default_factory=dict)

    def model_for(self, tier: Tier) -> str | None:
        m = self.models.get(tier, "")
        return None if not m or m.startswith("VERIFY:") else m


def load_routing(path: str | None = None) -> dict[str, Any]:
    """Parse routing.yaml (provider defaults, tier limits, prices, budget)."""
    from pathlib import Path

    import yaml

    from .. import SERVICE_ROOT

    p = Path(path or os.environ.get("MYE_ROUTING") or SERVICE_ROOT / "routing.yaml")
    data = yaml.safe_load(p.read_text()) or {}
    return dict(data)


def _url(value: str) -> str:
    return value.strip().rstrip("/")


def _tool_mode(raw: str | None) -> ToolMode:
    mode = (raw or "auto").strip().lower()
    if mode not in ("auto", "native", "json"):
        raise ValueError(f"MYE_LLM_TOOL_MODE must be auto, native or json (got {mode!r})")
    return mode  # type: ignore[return-value]


def _default_models(routing: Mapping[str, Any], pid: str) -> dict[Tier, str]:
    raw = (routing.get("defaults") or {}).get(pid, {}).get("models", {}) or {}
    return {t: str(raw.get(t, "")) for t in TIERS}


def from_env(env: Mapping[str, str], routing: Mapping[str, Any]) -> list[ProviderConfig]:
    """Autodetect providers from environment variables, in this order (first match per id wins):

    1. ANTHROPIC_API_KEY [+ ANTHROPIC_BASE_URL]                       -> id "anthropic", protocol anthropic
    2. OPENAI_API_KEY [+ OPENAI_BASE_URL]                             -> id "openai", protocol openai
    3. MYE_LLM_BASE_URL + MYE_LLM_API_KEY + MYE_LLM_PROTOCOL           -> id "proxy"
       models from MYE_LLM_MODEL_FAST / _STANDARD / _DEEP, or MYE_LLM_MODEL for every tier (required).
       MYE_LLM_TOOL_MODE optional (auto|native|json).
    Defaults (base URLs, per-tier model ids) come from `routing["defaults"][<id>]`.
    Result is sorted by `routing["order"]`.
    """
    defaults = routing.get("defaults") or {}
    found: dict[str, ProviderConfig] = {}

    key = env.get("ANTHROPIC_API_KEY", "").strip()
    if key:
        d = defaults.get("anthropic", {})
        base = env.get("ANTHROPIC_BASE_URL") or d.get("baseUrl") or "https://api.anthropic.com"
        found["anthropic"] = ProviderConfig(
            id="anthropic", protocol="anthropic", base_url=_url(base), api_key=Secret(key),
            models=_default_models(routing, "anthropic"),
        )

    key = env.get("OPENAI_API_KEY", "").strip()
    if key:
        d = defaults.get("openai", {})
        custom = env.get("OPENAI_BASE_URL", "").strip()
        base = custom or d.get("baseUrl") or "https://api.openai.com/v1"
        default_param = "max_tokens" if custom else d.get("maxTokensParam", "max_completion_tokens")
        found["openai"] = ProviderConfig(
            id="openai", protocol="openai", base_url=_url(base), api_key=Secret(key),
            models=_default_models(routing, "openai"),
            max_tokens_param=env.get("OPENAI_MAX_TOKENS_PARAM") or default_param,
        )

    base = env.get("MYE_LLM_BASE_URL", "").strip()
    if base:
        protocol = (env.get("MYE_LLM_PROTOCOL") or "openai").strip().lower()
        if protocol not in ("anthropic", "openai"):
            raise ValueError(f"MYE_LLM_PROTOCOL must be anthropic or openai (got {protocol!r})")
        every = env.get("MYE_LLM_MODEL", "").strip()
        models: dict[Tier, str] = {
            t: (env.get(f"MYE_LLM_MODEL_{t.upper()}", "").strip() or every) for t in TIERS
        }
        if not any(models.values()):
            raise ValueError(
                "MYE_LLM_BASE_URL is set but no model is configured: "
                "set MYE_LLM_MODEL (or MYE_LLM_MODEL_FAST / _STANDARD / _DEEP)"
            )
        pkey = env.get("MYE_LLM_API_KEY", "").strip()
        found["proxy"] = ProviderConfig(
            id="proxy", protocol=protocol,  # type: ignore[arg-type]
            base_url=_url(base), api_key=Secret(pkey) if pkey else None, models=models,
            tool_mode=_tool_mode(env.get("MYE_LLM_TOOL_MODE")),
            max_tokens_param=env.get("MYE_LLM_MAX_TOKENS_PARAM") or "max_tokens",
        )

    order = [str(i) for i in routing.get("order", [])]
    ranked = [found[i] for i in order if i in found]
    ranked += [c for i, c in found.items() if i not in order]
    return ranked


def prices(routing: Mapping[str, Any]) -> dict[str, ModelPrice]:
    """model id -> price from routing.yaml `prices`."""
    return {
        str(m): ModelPrice(input=float(p["in"]), output=float(p["out"]))
        for m, p in (routing.get("prices") or {}).items()
    }
