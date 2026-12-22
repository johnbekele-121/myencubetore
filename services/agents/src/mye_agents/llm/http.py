"""One shared httpx.AsyncClient for every provider, plus an incremental SSE parser."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from dataclasses import dataclass

import httpx

from .provider import ProviderError

MAX_SSE_LINE = 1_000_000


@dataclass(frozen=True, slots=True)
class SseEvent:
    event: str  # "" when the server sent no `event:` line ("message" semantics)
    data: str   # joined `data:` lines (newline-separated); "[DONE]" passes through unchanged


# One client per running event loop (an httpx client is bound to the loop it first connected on).
_clients: dict[int, tuple[asyncio.AbstractEventLoop, httpx.AsyncClient]] = {}


def _loop_key() -> tuple[int, asyncio.AbstractEventLoop]:
    loop = asyncio.get_running_loop()
    return id(loop), loop


def shared_client() -> httpx.AsyncClient:
    """Pooled client (keep-alive, sane limits/timeouts), one per running event loop."""
    key, loop = _loop_key()
    # drop entries whose loop is closed (or whose id was reused by a different loop)
    for k in [k for k, (lp, _) in _clients.items() if lp.is_closed() or (k == key and lp is not loop)]:
        _clients.pop(k, None)
    entry = _clients.get(key)
    if entry is None or entry[1].is_closed:
        client = httpx.AsyncClient(
            limits=httpx.Limits(max_connections=32, max_keepalive_connections=16),
            timeout=httpx.Timeout(connect=10.0, read=120.0, write=30.0, pool=10.0),
            follow_redirects=False,
        )
        _clients[key] = (loop, client)
        return client
    return entry[1]


_loopback: dict[int, tuple[asyncio.AbstractEventLoop, httpx.AsyncClient]] = {}


def loopback_shared_client() -> httpx.AsyncClient:
    """Pooled client for the internal API on 127.0.0.1 (trust_env=False: no proxy env, no netrc).
    Provider traffic uses shared_client() instead."""
    from mye_kit.events import loopback_client

    key, loop = _loop_key()
    for k in [k for k, (lp, _) in _loopback.items() if lp.is_closed() or (k == key and lp is not loop)]:
        _loopback.pop(k, None)
    entry = _loopback.get(key)
    if entry is None or entry[1].is_closed:
        client = loopback_client(httpx.Timeout(30.0))
        _loopback[key] = (loop, client)
        return client
    return entry[1]


async def aclose_shared() -> None:
    """Close the current loop's shared clients (CLI shutdown, tests)."""
    key, _ = _loop_key()
    for pool in (_clients, _loopback):
        entry = pool.pop(key, None)
        if entry is not None and not entry[1].is_closed:
            await entry[1].aclose()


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
        if len(line) > MAX_SSE_LINE:
            raise ProviderError("SSE line too long")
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
