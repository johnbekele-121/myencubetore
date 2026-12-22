"""Client for the Rust engines (engine-lambda). Envelope: {"op", "input"} -> {"output"} | {"error"}.

Transports:
- LambdaTransport: boto3 lambda invoke (production).
- HttpTransport: POST to a local engine dev server (`pnpm dev`).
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


class LambdaTransport:
    def __init__(self, function_name: str, client: Any | None = None) -> None:
        self.function_name = function_name
        if client is None:
            import boto3

            client = boto3.client("lambda")
        self.client = client

    def send(self, envelope: dict[str, Any]) -> dict[str, Any]:
        resp = self.client.invoke(FunctionName=self.function_name, InvocationType="RequestResponse",
                                  Payload=json.dumps(envelope).encode())
        body = json.loads(resp["Payload"].read() or b"{}")
        if resp.get("FunctionError"):
            raise EngineError(body.get("errorMessage", "engine function error"))
        return body


class HttpTransport:
    def __init__(self, url: str) -> None:
        self.url = url

    def send(self, envelope: dict[str, Any]) -> dict[str, Any]:
        req = urllib.request.Request(self.url, data=json.dumps(envelope).encode(),  # noqa: S310
                                     headers={"content-type": "application/json"}, method="POST")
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
        if "error" in resp:
            raise EngineError(str(resp["error"]))
        return resp.get("output")
