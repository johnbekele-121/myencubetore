"""Run-event publishing (see events.schema.json).

Adapters:
- LocalBus: in-memory, optionally mirrored to .mye-local/events/<runId>.jsonl for `pnpm dev`.
- AppSyncPublisher: AppSync Events HTTP publish (SigV4, service "appsync") to channel runs/<runId>.
Every publisher stamps a monotonic per-run `seq` and redacts secrets.
"""

from __future__ import annotations

import json
import threading
import urllib.request
from collections import defaultdict
from collections.abc import Callable
from pathlib import Path
from typing import Any, Protocol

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


Opener = Callable[[urllib.request.Request], Any]


class AppSyncPublisher(_Sequenced):
    """POST https://<http_domain>/event  {"channel": "runs/<runId>", "events": ["<json>"]}"""

    def __init__(self, http_domain: str, region: str, namespace: str = "runs",
                 credentials: Any | None = None, opener: Opener | None = None) -> None:
        super().__init__()
        self.url = f"https://{http_domain}/event"
        self.region, self.namespace = region, namespace
        self._credentials = credentials
        self._opener = opener or (lambda req: urllib.request.urlopen(req, timeout=5))  # noqa: S310

    def _creds(self) -> Any:
        if self._credentials is None:
            import boto3

            self._credentials = boto3.Session().get_credentials().get_frozen_credentials()
        return self._credentials

    def publish(self, run_id: str, type: str, **payload: Any) -> dict[str, Any]:
        from botocore.auth import SigV4Auth
        from botocore.awsrequest import AWSRequest

        ev = self.make(run_id, type, payload)
        body = json.dumps({"channel": f"{self.namespace}/{run_id}", "events": [json.dumps(ev)]})
        req = AWSRequest(method="POST", url=self.url, data=body, headers={"content-type": "application/json"})
        SigV4Auth(self._creds(), "appsync", self.region).add_auth(req)
        http = urllib.request.Request(  # noqa: S310
            self.url, data=body.encode(), headers=dict(req.headers.items()), method="POST")
        self._opener(http)
        return ev
