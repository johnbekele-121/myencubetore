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
import os
import threading
from collections import defaultdict
from collections.abc import Callable
from pathlib import Path
from typing import Any, Protocol
from urllib.parse import urlparse

import httpx

from .contracts import EVENT_TYPES, utcnow
from .redact import redact_obj


class EventPublisher(Protocol):
    def publish(self, run_id: str, type: str, **payload: Any) -> dict[str, Any]: ...


class _Sequenced:
    def __init__(self) -> None:
        self._seq: dict[str, int] = defaultdict(int)
        self._lock = threading.Lock()

    def forget_run(self, run_id: str) -> None:
        with self._lock:
            self._seq.pop(run_id, None)

    def make(self, run_id: str, type: str, payload: dict[str, Any]) -> dict[str, Any]:
        if type not in EVENT_TYPES:
            raise ValueError(f"unknown event type {type!r}")
        with self._lock:
            seq = self._seq[run_id]
            self._seq[run_id] = seq + 1
        return {"runId": run_id, "seq": seq, "ts": utcnow(), "type": type, **redact_obj(payload)}


_TERMINAL = frozenset({"run.done", "run.error"})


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
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with contextlib.suppress(OSError):
                path.parent.chmod(0o700)
            fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
            with contextlib.suppress(OSError):
                os.fchmod(fd, 0o600)
            with os.fdopen(fd, "a") as fh:
                fh.write(json.dumps(ev) + "\n")
            if type in _TERMINAL:
                self.forget_run(run_id)
        for fn in self._subs:
            fn(ev)
        return ev

    def of_type(self, type: str) -> list[dict[str, Any]]:
        return [e for e in self.events if e["type"] == type]


_log = logging.getLogger("mye_kit.events")
_FLUSH_NOW = frozenset({"agent.started", "agent.done", "run.started", "run.done", "run.error"})
_BATCH = 500
_RETRIES = 3


LOOPBACK_HOSTS = frozenset({"127.0.0.1", "::1", "localhost"})


def loopback_client(timeout: float | httpx.Timeout = 5.0, **kw: Any) -> httpx.AsyncClient:
    """Client for internal 127.0.0.1 traffic only: never reads HTTP(S)_PROXY / ALL_PROXY / NO_PROXY / netrc,
    so the internal bearer token cannot be diverted to a proxy."""
    return httpx.AsyncClient(timeout=timeout, trust_env=False, follow_redirects=False, **kw)


def check_loopback_url(url: str) -> None:
    parsed = urlparse(url)
    if parsed.scheme != "http" or (parsed.hostname or "") not in LOOPBACK_HOSTS:
        raise ValueError("internal API url must be http on a loopback host (127.0.0.1, ::1, localhost)")


class NodeEventPublisher(_Sequenced):
    """Batches events to `{api_url}/internal/events`. publish() never blocks or raises."""

    def __init__(self, api_url: str, token: str, *, flush_interval: float = 0.05, max_queue: int = 5000,
                 client: httpx.AsyncClient | None = None) -> None:
        super().__init__()
        check_loopback_url(api_url)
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
        self.rejected = 0
        self._auth_failed = False

    def publish(self, run_id: str, type: str, **payload: Any) -> dict[str, Any]:
        ev = self.make(run_id, type, payload)
        if self._auth_failed:
            self.rejected += 1
            if type in _TERMINAL:
                self.forget_run(run_id)
            return ev
        with self._qlock:
            self._queue.append(ev)
            self._trim()
        if type in _FLUSH_NOW:
            self._wake_flusher()
        return ev

    def _trim(self) -> None:
        """Caller holds _qlock. Bound the queue: drop oldest text.delta, then oldest non-lifecycle events."""
        for droppable in (lambda t: t == "text.delta", lambda t: t not in _FLUSH_NOW):
            over = len(self._queue) - self.max_queue
            if over <= 0:
                return
            kept: list[dict[str, Any]] = []
            for ev in self._queue:
                if over > 0 and droppable(ev["type"]):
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
            self._client = loopback_client()
        self._task = asyncio.create_task(self._run())

    async def _run(self) -> None:
        if self._wake is None:
            raise RuntimeError("publisher not started")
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
            self._client = loopback_client()
        async with self._flush_lock:
            while True:
                with self._qlock:
                    batch = self._queue[:_BATCH]
                    del self._queue[:len(batch)]
                if not batch:
                    return
                leftover = await self._deliver(batch)
                if self._auth_failed:
                    with self._qlock:
                        self.rejected += len(self._queue)
                        self._queue.clear()
                    return
                if leftover:
                    with self._qlock:
                        self._queue[:0] = leftover
                        self._trim()
                    return

    def _done(self, batch: list[dict[str, Any]]) -> None:
        """Batch is settled (sent or dropped): free per-run sequence state of finished runs."""
        for ev in batch:
            if ev["type"] in _TERMINAL:
                self.forget_run(ev["runId"])

    async def _deliver(self, batch: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Send a batch; returns the events that must be retried later (transient failure)."""
        status = await self._send(batch)
        if status is None:
            return batch
        if status < 300:
            self._done(batch)
            return []
        if status == 401:
            if not self._auth_failed:
                _log.error("internal token rejected; dropping events")
            self._auth_failed = True
            self.rejected += len(batch)
            self._done(batch)
            return []
        if status >= 500:
            return batch
        # deterministic 4xx: bisect until the offending event is isolated, then drop it
        if len(batch) == 1:
            ev = batch[0]
            self.rejected += 1
            _log.warning("event rejected by api (status %s): type=%s seq=%s", status, ev["type"], ev["seq"])
            self._done(batch)
            return []
        mid = len(batch) // 2
        left, right = batch[:mid], batch[mid:]
        rest = await self._deliver(left)
        if rest:
            return rest + right
        if self._auth_failed:
            self.rejected += len(right)
            self._done(right)
            return []
        return await self._deliver(right)

    async def _send(self, batch: list[dict[str, Any]]) -> int | None:
        """HTTP status, or None after retries on 5xx/transport errors."""
        if self._client is None:
            raise RuntimeError("publisher not started")
        headers = {"authorization": f"Bearer {self._token}"}
        for attempt in range(_RETRIES):
            try:
                resp = await self._client.post(self.url, json={"events": batch}, headers=headers)
                if resp.status_code < 500:
                    return resp.status_code
            except httpx.HTTPError:
                pass
            if attempt < _RETRIES - 1:
                await asyncio.sleep(0.01 * (2**attempt))
        return None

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
