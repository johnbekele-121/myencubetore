"""Run-event publishing (see events.schema.json).

Adapters:
- LocalBus: in-memory, optionally mirrored to .mye-local/events/<runId>.jsonl for `pnpm dev`.
- NodeEventPublisher: batched, non-blocking HTTP POST to the local Node process (/internal/events).
Every publisher stamps a monotonic per-run `seq` and redacts secrets.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import threading
from collections import defaultdict
from collections.abc import Callable
from pathlib import Path
from typing import Any, Protocol

import httpx

from .contracts import EVENT_TYPES, utcnow
from .redact import redact_obj


class EventPublisher(Protocol):
    def publish(self, run_id: str, type: str, **payload: Any) -> dict[str, Any]: ...


class _Sequenced:
    def __init__(self) -> None:
        self._seq: dict[str, int] = defaultdict(int)
        self._lock = threading.Lock()

    def make(self, run_id: str, type: str, payload: dict[str, Any]) -> dict[str, Any]:
        if type not in EVENT_TYPES:
            raise ValueError(f"unknown event type {type!r}")
        with self._lock:
            seq = self._seq[run_id]
            self._seq[run_id] = seq + 1
        return {"runId": run_id, "seq": seq, "ts": utcnow(), "type": type, **redact_obj(payload)}


class LocalBus(_Sequenced):
    def __init__(self, root: Path | None = None) -> None:
        super().__init__()
        self.events: list[dict[str, Any]] = []
        self.root = root
        self._subs: list[Callable[[dict[str, Any]], None]] = []

    def subscribe(self, fn: Callable[[dict[str, Any]], None]) -> None:
        self._subs.append(fn)

    def publish(self, run_id: str, type: str, **payload: Any) -> dict[str, Any]:
        ev = self.make(run_id, type, payload)
        self.events.append(ev)
        if self.root is not None:
            path = self.root / "events" / f"{run_id}.jsonl"
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open("a") as fh:
                fh.write(json.dumps(ev) + "\n")
        for fn in self._subs:
            fn(ev)
        return ev

    def of_type(self, type: str) -> list[dict[str, Any]]:
        return [e for e in self.events if e["type"] == type]


_log = logging.getLogger("mye_kit.events")
_FLUSH_NOW = frozenset({"agent.started", "agent.done", "run.started", "run.done", "run.error"})
_BATCH = 500
_RETRIES = 3


class NodeEventPublisher(_Sequenced):
    """Batches events to `{api_url}/internal/events`. publish() never blocks or raises."""

    def __init__(self, api_url: str, token: str, *, flush_interval: float = 0.05, max_queue: int = 5000,
                 client: httpx.AsyncClient | None = None) -> None:
        super().__init__()
        self.url = f"{api_url.rstrip('/')}/internal/events"
        self._token = token
        self.flush_interval = flush_interval
        self.max_queue = max_queue
        self._client = client
        self._owns_client = client is None
        self._queue: list[dict[str, Any]] = []
        self._qlock = threading.Lock()
        self._flush_lock: asyncio.Lock | None = None
        self._wake: asyncio.Event | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._task: asyncio.Task[None] | None = None
        self._stopping = False
        self.dropped = 0

    def publish(self, run_id: str, type: str, **payload: Any) -> dict[str, Any]:
        ev = self.make(run_id, type, payload)
        with self._qlock:
            self._queue.append(ev)
            self._trim()
        if type in _FLUSH_NOW:
            self._wake_flusher()
        return ev

    def _trim(self) -> None:
        """Caller holds _qlock. Drop oldest text.delta events until within max_queue (or none left)."""
        over = len(self._queue) - self.max_queue
        if over <= 0:
            return
        kept: list[dict[str, Any]] = []
        for ev in self._queue:
            if over > 0 and ev["type"] == "text.delta":
                over -= 1
                self.dropped += 1
            else:
                kept.append(ev)
        self._queue = kept

    def _wake_flusher(self) -> None:
        loop, wake = self._loop, self._wake
        if loop is None or wake is None:
            return
        with contextlib.suppress(RuntimeError):  # loop closed
            loop.call_soon_threadsafe(wake.set)

    async def start(self) -> None:
        if self._task is not None:
            return
        self._loop = asyncio.get_running_loop()
        self._wake = asyncio.Event()
        self._flush_lock = asyncio.Lock()
        self._stopping = False
        if self._client is None:
            self._client = httpx.AsyncClient(timeout=5.0)
        self._task = asyncio.create_task(self._run())

    async def _run(self) -> None:
        assert self._wake is not None
        while not self._stopping:
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(self._wake.wait(), timeout=self.flush_interval)
            self._wake.clear()
            try:
                await self.flush()
            except Exception:
                _log.warning("event flush failed")

    async def flush(self) -> None:
        if self._flush_lock is None:
            self._flush_lock = asyncio.Lock()
        if self._client is None:
            self._client = httpx.AsyncClient(timeout=5.0)
        async with self._flush_lock:
            while True:
                with self._qlock:
                    batch = self._queue[:_BATCH]
                    del self._queue[:len(batch)]
                if not batch:
                    return
                if not await self._send(batch):
                    with self._qlock:
                        self._queue[:0] = batch
                        self._trim()
                    return

    async def _send(self, batch: list[dict[str, Any]]) -> bool:
        assert self._client is not None
        headers = {"authorization": f"Bearer {self._token}"}
        for attempt in range(_RETRIES):
            try:
                resp = await self._client.post(self.url, json={"events": batch}, headers=headers)
                if resp.status_code < 300:
                    return True
            except httpx.HTTPError:
                pass
            if attempt < _RETRIES - 1:
                await asyncio.sleep(0.01 * (2**attempt))
        return False

    async def aclose(self) -> None:
        self._stopping = True
        if self._wake is not None:
            self._wake.set()
        if self._task is not None:
            await self._task
            self._task = None
        await self.flush()
        if self._owns_client and self._client is not None:
            await self._client.aclose()
            self._client = None
