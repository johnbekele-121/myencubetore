"""One shared httpx.AsyncClient for every provider, plus an incremental SSE parser. Implemented in WP3a."""

from __future__ import annotations

from collections.abc import AsyncIterator
from dataclasses import dataclass

import httpx


@dataclass(frozen=True, slots=True)
class SseEvent:
    event: str  # "" when the server sent no `event:` line ("message" semantics)
    data: str   # joined `data:` lines (newline-separated); "[DONE]" passes through unchanged


def shared_client() -> httpx.AsyncClient:
    """Process-wide pooled client (keep-alive, sane limits/timeouts). Same instance on every call."""
    raise NotImplementedError


async def aclose_shared() -> None:
    """Close the shared client (CLI shutdown, tests)."""
    raise NotImplementedError


async def iter_sse(resp: httpx.Response) -> AsyncIterator[SseEvent]:
    """Parse `text/event-stream` incrementally from resp.aiter_lines(): multi-line data, comments (`:`),
    blank-line dispatch, optional `event:`. Never buffers the whole body."""
    raise NotImplementedError
    yield  # pragma: no cover
