"""OpenAI Chat Completions adapter (OpenAI and every OpenAI-compatible proxy). Implemented in WP3c."""

from __future__ import annotations

from collections.abc import AsyncIterator

import httpx

from .config import ProviderConfig
from .types import ChatRequest, StreamEvent


class OpenAICompatProvider:
    def __init__(self, cfg: ProviderConfig, client: httpx.AsyncClient | None = None) -> None:
        self.id = cfg.id
        self.cfg = cfg
        self._client = client  # None -> llm.http.shared_client()

    def stream(self, req: ChatRequest, model: str) -> AsyncIterator[StreamEvent]:
        raise NotImplementedError

    async def list_models(self) -> list[str]:
        raise NotImplementedError
