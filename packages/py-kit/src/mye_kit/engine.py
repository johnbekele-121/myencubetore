"""Client for the Rust engines. Envelope: {"op", "input"} -> {"ok": true, "output"} | {"ok": false, "error"}.

Transports:
- InProcessTransport: the `mye_engine` PyO3 module, called in-process (default).
- HttpTransport: POST to an engine HTTP server.
- LocalTransport: any callable(op, input) -> output (tests, fakes).
"""

from __future__ import annotations

import json
import urllib.request
from collections.abc import Callable
from typing import Any, Protocol

from .contracts import ENGINE_OPS


class EngineError(RuntimeError):
    pass


class Transport(Protocol):
    def send(self, envelope: dict[str, Any]) -> dict[str, Any]: ...


class InProcessTransport:
    """Calls the Rust engines through the `mye_engine` extension module (imported lazily)."""

    def send(self, envelope: dict[str, Any]) -> dict[str, Any]:
        try:
            import mye_engine
        except ImportError as e:
            raise EngineError("engine_unavailable: run `uv sync --all-packages`") from e
        return json.loads(mye_engine.call(json.dumps(envelope)))


class HttpTransport:
    def __init__(self, url: str) -> None:
        self.url = url

    def send(self, envelope: dict[str, Any]) -> dict[str, Any]:
        req = urllib.request.Request(self.url, data=json.dumps(envelope).encode(),  # noqa: S310
                                     headers={"content-type": "application/json"}, method="POST")
        # nosemgrep: python.lang.security.audit.dynamic-urllib-use-detected.dynamic-urllib-use-detected -- URL is operator configuration (engine endpoint), never user input  # noqa: E501
        with urllib.request.urlopen(req, timeout=10) as r:  # noqa: S310
            return json.loads(r.read())


class LocalTransport:
    def __init__(self, fn: Callable[[str, dict[str, Any]], Any]) -> None:
        self.fn = fn

    def send(self, envelope: dict[str, Any]) -> dict[str, Any]:
        return {"output": self.fn(envelope["op"], envelope["input"])}


class EngineClient:
    def __init__(self, transport: Transport) -> None:
        self.transport = transport

    def call(self, op: str, input: dict[str, Any]) -> Any:
        if op not in ENGINE_OPS:
            raise EngineError(f"unknown engine op {op!r}")
        resp = self.transport.send({"op": op, "input": input})
        err = resp.get("error")
        if err is not None or resp.get("ok") is False:
            if isinstance(err, dict):
                raise EngineError(f"{err.get('code', 'engine_error')}: {err.get('message', '')}")
            raise EngineError(str(err) if err is not None else "engine_error")
        return resp.get("output")


def default_engine() -> EngineClient:
    return EngineClient(InProcessTransport())
