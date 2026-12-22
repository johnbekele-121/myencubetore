"""Test connection: list models, then probe one model for streaming and native tool support.

Uses the real adapters (so auth headers, URLs and error mapping are the ones production calls use) over the
shared HTTP client. Error messages are fixed strings per code: never headers, keys or URLs.
"""

from __future__ import annotations

import asyncio
import dataclasses
import time
from typing import Any, Literal

import httpx
from mye_kit.contracts import ModelInfo, ProviderTestError, ProviderTestResult
from mye_kit.redact import redact

from ..llm.config import ProviderConfig
from ..llm.factory import build_provider
from ..llm.provider import AuthError, ProviderError, ProviderUnavailable, ThrottleError
from ..llm.types import ChatRequest, Done, Message, ToolSpec

PROBE_TIMEOUT_S = 10.0
PROBE_MAX_TOKENS = 16  # some models reject 1; still a tiny request

ErrorCode = Literal["auth", "network", "timeout", "protocol", "not_found", "unknown"]

_MESSAGES: dict[str, str] = {
    "auth": "The provider rejected the credentials.",
    "network": "Could not connect to the provider. Check the base URL and your network.",
    "timeout": "The provider did not answer within 10 seconds.",
    "not_found": "The provider answered 404. Check the base URL or the model id.",
    "protocol": "The provider answered, but not in the expected format for this protocol.",
    "unknown": "The provider returned an error.",
}

_PING_TOOL = ToolSpec(
    name="ping",
    description="Call this tool with no arguments.",
    input_schema={"type": "object", "properties": {}, "additionalProperties": False},
)


def map_error(exc: BaseException) -> ProviderTestError:
    code: ErrorCode
    if isinstance(exc, TimeoutError | httpx.TimeoutException):
        code = "timeout"
    elif isinstance(exc, AuthError):
        code = "auth"
    elif isinstance(exc, ProviderUnavailable):
        text = str(exc).lower()
        if exc.status is not None:
            code = "unknown"
        elif "timeout" in text or "timed out" in text:
            code = "timeout"
        else:
            code = "network"
    elif isinstance(exc, httpx.TransportError):
        code = "network"
    elif isinstance(exc, ThrottleError):
        code = "unknown"
    elif isinstance(exc, ProviderError):
        if exc.status == 404:
            code = "not_found"
        elif exc.status is None:
            code = "protocol"
        else:
            code = "unknown"
    else:
        code = "unknown"
    msg = _MESSAGES[code]
    status = getattr(exc, "status", None)
    if status and code not in ("timeout", "network"):
        msg = f"{msg} (HTTP {status})"
    return ProviderTestError(code=code, message=redact(msg)[:300])


async def _drain(provider: Any, req: ChatRequest, model: str) -> list[Any]:
    async with asyncio.timeout(PROBE_TIMEOUT_S):
        return [ev async for ev in provider.stream(req, model)]


def _fatal(e: ProviderError) -> bool:
    """Errors that say nothing about capabilities: credentials, load, connectivity, unknown model."""
    return isinstance(e, AuthError | ThrottleError | ProviderUnavailable) or e.status == 404


async def probe(
    cfg: ProviderConfig, *, preferred: list[str], client: httpx.AsyncClient | None = None
) -> ProviderTestResult:
    """`preferred`: model ids to probe, best first (the first one the endpoint lists; when the listing is
    empty, the first preferred). Never raises: failures come back in `error`."""
    t0 = time.monotonic()
    native = dataclasses.replace(cfg, tool_mode="native", timeout_s=PROBE_TIMEOUT_S)
    provider = build_provider(native, client)
    models: list[ModelInfo] = []

    def elapsed() -> int:
        return int((time.monotonic() - t0) * 1000)

    try:
        async with asyncio.timeout(PROBE_TIMEOUT_S):
            ids = await provider.list_models()
        listed = list(dict.fromkeys(ids))
        chosen = (
            next((m for m in preferred if m in listed), None)
            or (listed[0] if listed else None)
            or (preferred[0] if preferred else None)
        )
        streaming = False
        tools: Literal["native", "json", "unknown"] = "unknown"
        if chosen is not None:
            hello = ChatRequest(
                system="", messages=[Message.user("Reply with the word ok.")], max_tokens=PROBE_MAX_TOKENS
            )
            try:
                streaming = any(isinstance(e, Done) for e in await _drain(provider, hello, chosen))
            except ProviderError as e:
                if _fatal(e):
                    raise
            if streaming:
                call = ChatRequest(
                    system="",
                    messages=[Message.user("Call the ping tool now.")],
                    tools=[_PING_TOOL],
                    max_tokens=PROBE_MAX_TOKENS,
                )
                try:
                    await _drain(provider, call, chosen)
                    tools = "native"  # the API accepted `tools` (and possibly called the tool)
                except ProviderError as e:
                    if _fatal(e):
                        raise
                    tools = "json"  # `tools` was rejected: the JSON shim will be used
        models = [
            ModelInfo(id=m, tools=tools if m == chosen else "unknown", streaming=streaming) for m in listed
        ]
        if chosen is not None and chosen not in listed:
            models.insert(0, ModelInfo(id=chosen, tools=tools, streaming=streaming))
        return ProviderTestResult(ok=True, models=models[:500], latency_ms=elapsed())
    except Exception as e:
        return ProviderTestResult(ok=False, models=models, latency_ms=elapsed(), error=map_error(e))
