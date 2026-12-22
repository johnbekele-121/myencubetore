"""One shared httpx.AsyncClient for every provider, plus an incremental SSE parser."""

from __future__ import annotations

from collections.abc import AsyncIterator
from dataclasses import dataclass

import httpx


@dataclass(frozen=True, slots=True)
class SseEvent:
    event: str  # "" when the server sent no `event:` line ("message" semantics)
    data: str   # joined `data:` lines (newline-separated); "[DONE]" passes through unchanged


_client: httpx.AsyncClient | None = None


def shared_client() -> httpx.AsyncClient:
    """Process-wide pooled client (keep-alive, sane limits/timeouts). Same instance on every call."""
    global _client
    if _client is None or _client.is_closed:
        _client = httpx.AsyncClient(
            limits=httpx.Limits(max_connections=32, max_keepalive_connections=16),
            timeout=httpx.Timeout(connect=10.0, read=120.0, write=30.0, pool=10.0),
            follow_redirects=False,
        )
    return _client


async def aclose_shared() -> None:
    """Close the shared client (CLI shutdown, tests)."""
    global _client
    client, _client = _client, None
    if client is not None and not client.is_closed:
        await client.aclose()


def _field(line: str) -> tuple[str, str]:
    name, sep, value = line.partition(":")
    if sep and value.startswith(" "):
        value = value[1:]
    return name, value


async def iter_sse(resp: httpx.Response) -> AsyncIterator[SseEvent]:
    """Parse `text/event-stream` incrementally from resp.aiter_lines(): multi-line data, comments (`:`),
    blank-line dispatch, optional `event:`. Never buffers the whole body."""
    event = ""
    data: list[str] = []
    async for line in resp.aiter_lines():
        if line == "":
            if data:
                yield SseEvent(event, "\n".join(data))
            event, data = "", []
            continue
        if line.startswith(":"):
            continue
        name, value = _field(line)
        if name == "data":
            data.append(value)
        elif name == "event":
            event = value
    if data:
        yield SseEvent(event, "\n".join(data))
