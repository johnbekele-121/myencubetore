"""OpenAI Chat Completions adapter (OpenAI and every OpenAI-compatible proxy), no SDK.

User-configured headers are applied after the defaults on purpose, so they may override `authorization`
(gateways that want a different scheme). Hop-by-hop headers are rejected when settings are saved
(`FORBIDDEN_HEADERS`).
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from dataclasses import dataclass
from typing import Any

import httpx
from mye_kit.redact import redact

from . import http as llm_http
from .config import ProviderConfig
from .provider import AuthError, ProviderError, ProviderUnavailable, ThrottleError
from .types import (
    ChatRequest,
    ChatResponse,
    Done,
    Message,
    StopReason,
    StreamEvent,
    TextBlock,
    TextDelta,
    ToolCall,
    ToolCallReady,
    ToolResult,
    Usage,
)

MAX_TEXT_CHARS = 400_000
MAX_TOOL_ARG_CHARS = 200_000

_FINISH: dict[str, StopReason] = {
    "stop": "end_turn",
    "tool_calls": "tool_use",
    "function_call": "tool_use",
    "length": "max_tokens",
    "content_filter": "end_turn",
}


@dataclass(slots=True)
class _PendingCall:
    id: str = ""
    name: str = ""
    args: str = ""


def _trunc(s: str, n: int = 300) -> str:
    """Provider-supplied text is redacted (before cutting, so a secret is never split) then clipped."""
    return redact(s)[:n]


def _build_messages(req: ChatRequest) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    if req.system:
        out.append({"role": "system", "content": req.system})
    for m in req.messages:
        out.extend(_convert(m))
    return out


def _convert(m: Message) -> list[dict[str, Any]]:
    if m.role == "assistant":
        text = "".join(b.text for b in m.content if isinstance(b, TextBlock))
        calls = [
            {
                "id": b.id,
                "type": "function",
                "function": {"name": b.name, "arguments": json.dumps(b.input)},
            }
            for b in m.content
            if isinstance(b, ToolCall)
        ]
        msg: dict[str, Any] = {"role": "assistant", "content": text or None}
        if calls:
            msg["tool_calls"] = calls
        return [msg]
    out: list[dict[str, Any]] = []
    for b in m.content:
        if isinstance(b, ToolResult):
            content = f"ERROR: {b.content}" if b.is_error else b.content
            out.append({"role": "tool", "tool_call_id": b.call_id, "content": content})
    text = "".join(b.text for b in m.content if isinstance(b, TextBlock))
    if text:
        out.append({"role": "user", "content": text})
    return out


def _retry_after(headers: httpx.Headers) -> float | None:
    ra = headers.get("retry-after")
    if ra:
        try:
            return float(ra)
        except ValueError:
            pass
    ms = headers.get("retry-after-ms")
    if ms:
        try:
            return float(ms) / 1000
        except ValueError:
            pass
    return None


def _error_markers(body: bytes) -> str:
    """Lower-cased `code type` of the error object, for classification."""
    try:
        data = json.loads(body)
    except ValueError:
        return ""
    err = data.get("error") if isinstance(data, dict) else None
    if isinstance(err, dict):
        return f"{err.get('code') or ''} {err.get('type') or ''}".lower()
    return ""


def _error_message(body: bytes) -> str:
    try:
        data = json.loads(body)
    except ValueError:
        return _trunc(body.decode("utf-8", "replace").strip())
    err = data.get("error") if isinstance(data, dict) else None
    if isinstance(err, dict):
        return _trunc(str(err.get("message") or err))
    if isinstance(err, str):
        return _trunc(err)
    if isinstance(data, dict) and data.get("message"):
        return _trunc(str(data["message"]))
    return _trunc(str(data))


class OpenAICompatProvider:
    def __init__(self, cfg: ProviderConfig, client: httpx.AsyncClient | None = None) -> None:
        self.id = cfg.id
        self.cfg = cfg
        self._client = client  # None -> llm.http.shared_client()

    # ---------- request ----------
    def _headers(self, *, sse: bool) -> dict[str, str]:
        h: dict[str, str] = {"content-type": "application/json"}
        if sse:
            h["accept"] = "text/event-stream"
        if self.cfg.api_key is not None:
            h["authorization"] = f"Bearer {self.cfg.api_key.reveal()}"
        h.update(self.cfg.headers)
        return h

    def _body(self, req: ChatRequest, model: str) -> dict[str, Any]:
        body: dict[str, Any] = {
            "model": model,
            "stream": True,
            "stream_options": {"include_usage": True},
            self.cfg.max_tokens_param: req.max_tokens,
            "messages": _build_messages(req),
        }
        if req.temperature is not None:
            body["temperature"] = req.temperature
        if req.tools:
            body["tools"] = [
                {
                    "type": "function",
                    "function": {"name": t.name, "description": t.description, "parameters": t.input_schema},
                }
                for t in req.tools
            ]
            if req.tool_choice == "none":
                body["tool_choice"] = "none"
        return body

    def _http(self) -> httpx.AsyncClient:
        return self._client if self._client is not None else llm_http.shared_client()

    async def _raise_for_status(self, resp: httpx.Response) -> None:
        if resp.status_code < 400:
            return
        raw = await resp.aread()
        status = resp.status_code
        if status == 429:
            if "insufficient_quota" in _error_markers(raw[:4000]):
                raise AuthError(f"quota exhausted for provider {self.id}", status=status)
            raise ThrottleError(
                f"rate limited by provider {self.id}", status=status, retry_after=_retry_after(resp.headers)
            )
        if status in (401, 403):
            raise AuthError(f"authentication failed for provider {self.id}", status=status)
        if status >= 500:
            raise ProviderUnavailable(f"provider {self.id} unavailable (HTTP {status})", status=status)
        if status == 408:
            raise ProviderUnavailable(f"provider {self.id} timed out (HTTP {status})", status=status)
        detail = redact(_error_message(raw[:4000]))
        low = detail.lower()
        if status != 404 and "model" in low and ("not found" in low or "does not exist" in low):
            status = 404  # unknown model: the router skips to the next candidate
        raise ProviderError(f"provider {self.id} rejected the request: {detail}", status=status)

    # ---------- stream ----------
    async def stream(self, req: ChatRequest, model: str) -> AsyncIterator[StreamEvent]:
        url = f"{self.cfg.base_url.rstrip('/')}/chat/completions"
        text_parts: list[str] = []
        calls: dict[int, _PendingCall] = {}
        alias: dict[int, int] = {}  # wire index -> key in `calls` (differs when a proxy reuses indexes)
        usage = Usage()
        finish: str | None = None
        resp_model = ""
        finished = False
        text_chars = 0

        try:
            async with self._http().stream(
                "POST", url, headers=self._headers(sse=True), json=self._body(req, model),
                timeout=self.cfg.timeout_s,
            ) as resp:
                await self._raise_for_status(resp)
                async for ev in llm_http.iter_sse(resp):
                    data = ev.data.strip()
                    if not data:
                        continue
                    if data == "[DONE]":
                        break
                    try:
                        chunk = json.loads(data)
                    except ValueError:
                        continue
                    if not isinstance(chunk, dict):
                        continue
                    if chunk.get("error"):
                        self._raise_stream_error(chunk["error"])
                    if chunk.get("model"):
                        resp_model = str(chunk["model"])
                    u = chunk.get("usage")
                    if isinstance(u, dict):
                        details = u.get("prompt_tokens_details") or {}
                        usage = Usage(
                            input_tokens=int(u.get("prompt_tokens") or 0),
                            output_tokens=int(u.get("completion_tokens") or 0),
                            cache_read_tokens=int(details.get("cached_tokens") or 0)
                            if isinstance(details, dict)
                            else 0,
                        )
                    choices = chunk.get("choices")
                    if not choices:
                        continue
                    choice = choices[0]
                    delta = choice.get("delta") or {}
                    content = delta.get("content")
                    if content:
                        text_chars += len(content)
                        if text_chars > MAX_TEXT_CHARS:
                            raise ProviderError("response too large")
                        text_parts.append(content)
                        yield TextDelta(content)
                    for tc in delta.get("tool_calls") or []:
                        p = self._pending_for(calls, alias, tc)
                        fn = tc.get("function") or {}
                        name = fn.get("name")
                        if name:
                            # some proxies repeat the full name on every delta: assign, don't append
                            p.name = name if name == p.name else p.name + name
                        if fn.get("arguments"):
                            p.args += fn["arguments"]
                            if len(p.args) > MAX_TOOL_ARG_CHARS:
                                raise ProviderError("response too large")
                    if choice.get("finish_reason"):
                        finish = choice["finish_reason"]
                        finished = True
        except httpx.TimeoutException as e:
            raise ProviderUnavailable(f"provider {self.id} timed out") from e
        except httpx.TransportError as e:
            raise ProviderUnavailable(f"provider {self.id} connection failed: {type(e).__name__}") from e

        if not finished:
            raise ProviderUnavailable("stream ended early")

        tool_calls: list[ToolCall] = []
        for idx in sorted(calls):
            p = calls[idx]
            tool_calls.append(ToolCall(id=p.id or f"call_{idx}", name=p.name, input=_parse_args(p.args)))
        for tc in tool_calls:
            yield ToolCallReady(tc)

        stop: StopReason = _FINISH.get(finish or "", "end_turn")
        if tool_calls and stop == "end_turn":
            stop = "tool_use"
        content: list[TextBlock | ToolCall] = []
        text = "".join(text_parts)
        if text:
            content.append(TextBlock(text))
        content.extend(tool_calls)
        yield Done(ChatResponse(content=content, stop_reason=stop, usage=usage, model=resp_model or model))

    @staticmethod
    def _pending_for(
        calls: dict[int, _PendingCall], alias: dict[int, int], tc: dict[str, Any]
    ) -> _PendingCall:
        """Find or start the pending call a delta belongs to (tolerates missing/reused indexes)."""
        tid = tc.get("id") or ""
        raw_idx = tc.get("index")
        nxt = max(calls) + 1 if calls else 0
        if isinstance(raw_idx, int) and not isinstance(raw_idx, bool):
            key = alias.get(raw_idx, raw_idx)
            p = calls.get(key)
            if p is None:
                key = alias[raw_idx] = raw_idx if raw_idx not in calls else nxt
                p = calls[key] = _PendingCall()
            elif tid and p.id and tid != p.id:
                alias[raw_idx] = nxt
                p = calls[nxt] = _PendingCall()
        else:
            fn = tc.get("function") or {}
            if calls and not tid and not fn.get("name"):
                p = calls[max(calls)]  # bare argument fragment: continues the latest call
            else:
                p = calls[nxt] = _PendingCall()
        if tid and not p.id:
            p.id = tid
        return p

    def _raise_stream_error(self, err: Any) -> None:
        if isinstance(err, dict):
            msg = _trunc(str(err.get("message") or err))
            marker = f"{err.get('code') or ''} {err.get('type') or ''}".lower()
        else:
            msg = _trunc(str(err))
            marker = msg.lower()
        if "insufficient_quota" in marker:
            raise AuthError(f"quota exhausted for provider {self.id}", status=429)
        if "rate_limit" in marker or "overloaded" in marker or "429" in marker:
            raise ThrottleError(msg, status=429)
        raise ProviderError(msg)

    # ---------- models ----------
    async def list_models(self) -> list[str]:
        url = f"{self.cfg.base_url.rstrip('/')}/models"
        try:
            resp = await self._http().get(url, headers=self._headers(sse=False), timeout=self.cfg.timeout_s)
        except httpx.TimeoutException as e:
            raise ProviderUnavailable(f"provider {self.id} timed out") from e
        except httpx.TransportError as e:
            raise ProviderUnavailable(f"provider {self.id} connection failed: {type(e).__name__}") from e
        await self._raise_for_status(resp)
        try:
            data = resp.json()
        except ValueError as e:
            raise ProviderError(f"provider {self.id} returned a non-JSON models listing") from e
        items: Any
        if isinstance(data, list):
            items = data
        elif isinstance(data, dict):
            items = data.get("data") or data.get("models") or []
        else:
            items = []
        if not isinstance(items, list):
            raise ProviderError(f"provider {self.id} returned an invalid models listing")
        ids: list[str] = []
        for it in items:
            if isinstance(it, str):
                ids.append(it)
            elif isinstance(it, dict):
                v = it.get("id") or it.get("name")
                if v:
                    ids.append(str(v))
        return ids


def _parse_args(raw: str) -> dict[str, Any]:
    if not raw.strip():
        return {}
    try:
        val = json.loads(raw)
    except ValueError:
        return {"__invalid_json__": raw[:2000]}
    if not isinstance(val, dict):
        return {"__invalid_json__": raw[:2000]}
    return val
