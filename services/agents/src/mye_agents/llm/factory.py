"""Build a Provider from a ProviderConfig."""

from __future__ import annotations

import httpx

from .anthropic import AnthropicProvider
from .config import ProviderConfig
from .json_tools import JsonToolShim
from .openai_compat import OpenAICompatProvider
from .provider import Provider


def build_provider(cfg: ProviderConfig, client: httpx.AsyncClient | None = None) -> Provider:
    inner: Provider
    if cfg.protocol == "anthropic":
        inner = AnthropicProvider(cfg, client)
    else:
        inner = OpenAICompatProvider(cfg, client)
    return JsonToolShim(inner) if cfg.tool_mode == "json" else inner
