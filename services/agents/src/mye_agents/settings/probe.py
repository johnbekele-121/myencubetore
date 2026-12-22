"""Test connection: list models, then probe one model for streaming and native tool support.

Uses the real adapters (so auth headers, URLs and error mapping are the ones production calls use) over the
shared HTTP client. Error messages are fixed strings per code: never headers, keys or URLs.
"""

from __future__ import annotations

import asyncio
import dataclasses
import re
import time
from typing import Any, Literal

import httpx
from mye_kit.contracts import ModelInfo, ProviderTestError, ProviderTestResult
from mye_kit.redact import redact

from ..llm.config import ProviderConfig
from ..llm.factory import build_provider
from ..llm.provider import AuthError, ProviderError, ProviderUnavailable, ThrottleError
from ..llm.types import ChatRequest, Done, Message, ToolCallReady, ToolSpec

PROBE_TIMEOUT_S = 10.0  # per request
PROBE_TOTAL_S = 16.0  # whole probe; the service allows 18 s for the endpoint, the Node proxy 25 s
MAX_MODEL_ID = 200
_NO_LISTING = frozenset({404, 405, 501})  # proxies without GET /models
_NON_CHAT = re.compile(r"embed|whisper|tts|dall-e|moderation|image", re.IGNORECASE)
_TOOLS_WORDS = ("tool", "function")
PROBE_MAX_TOKENS = 16  # some models reject 1; still a tiny request

ErrorCode = Literal["auth", "network", "timeout", "protocol", "not_found", "unknown"]

_MESSAGES: dict[str, str] = {
    "auth": "The provider rejected the credentials.",
    "network": "Could not connect to the provider. Check the base URL and your network.",
    "timeout": "The provider did not answer in time.",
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


def clean_ids(ids: list[str]) -> list[str]:
    """Model ids from an untrusted listing: printable, non-empty, length-capped, unique."""
    out = [i.strip() for i in ids if isinstance(i, str)]
    return list(dict.fromkeys(i for i in out if i and len(i) <= MAX_MODEL_ID and i.isprintable()))


def pick_model(listed: list[str], preferred: list[str]) -> str | None:
    """First preferred model the endpoint lists, else the first listed chat-looking model, else the first
    configured one (listing empty or unavailable)."""
    return (
        next((m for m in preferred if m in listed), None)
        or next((m for m in listed if not _NON_CHAT.search(m)), None)
        or (preferred[0] if preferred else None)
    )


async def probe(
    cfg: ProviderConfig, *, preferred: list[str], client: httpx.AsyncClient | None = None
) -> ProviderTestResult:
    """`preferred`: configured model ids, best first. Never raises: failures come back in `error`.
    Bounded by PROBE_TOTAL_S. Tool support is "native" only when the model really returned a tool call,
    "json" only after a 400 that talks about tools, otherwise "unknown"."""
    t0 = time.monotonic()
    native = dataclasses.replace(cfg, tool_mode="native", timeout_s=PROBE_TIMEOUT_S)
    provider = build_provider(native, client)
    models: list[ModelInfo] = []

    def elapsed() -> int:
        return int((time.monotonic() - t0) * 1000)

    try:
        async with asyncio.timeout(PROBE_TOTAL_S):
            try:
                async with asyncio.timeout(PROBE_TIMEOUT_S):
                    listed = clean_ids(await provider.list_models())
            except ProviderError as e:
                if e.status not in _NO_LISTING:
                    raise
                listed = []  # no /models: fall back to the configured models
            preferred = clean_ids(preferred)
            chosen = pick_model(listed, preferred)
            if chosen is None:
                return ProviderTestResult(
                    ok=False, models=[], latency_ms=elapsed(),
                    error=ProviderTestError(
                        code="unknown",
                        message="The provider lists no models. Add a model id and test again."),
                )
            streaming = False
            tools: Literal["native", "json", "unknown"] = "unknown"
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
                    events = await _drain(provider, call, chosen)
                    if any(isinstance(e, ToolCallReady) for e in events):
                        tools = "native"
                except ProviderError as e:
                    if _fatal(e):
                        raise
                    if e.status == 400 and any(w in str(e).lower() for w in _TOOLS_WORDS):
                        tools = "json"  # `tools` was rejected: the JSON shim will be used
            models = [
                ModelInfo(id=m, tools=tools if m == chosen else "unknown", streaming=streaming)
                for m in listed
            ]
            if chosen not in listed:
                models.insert(0, ModelInfo(id=chosen, tools=tools, streaming=streaming))
            return ProviderTestResult(ok=True, models=models[:500], latency_ms=elapsed())
    except Exception as e:
        return ProviderTestResult(ok=False, models=models, latency_ms=elapsed(), error=map_error(e))
