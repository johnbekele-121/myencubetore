"""OpenAI Chat Completions adapter (OpenAI and every OpenAI-compatible proxy), no SDK."""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from dataclasses import dataclass
from typing import Any

import httpx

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
    return s if len(s) <= n else s[:n]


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
        return body

    def _http(self) -> httpx.AsyncClient:
        return self._client if self._client is not None else llm_http.shared_client()

    async def _raise_for_status(self, resp: httpx.Response) -> None:
        if resp.status_code < 400:
            return
        raw = await resp.aread()
        status = resp.status_code
        if status == 429:
            raise ThrottleError(
                f"rate limited by provider {self.id}", status=status, retry_after=_retry_after(resp.headers)
            )
        if status in (401, 403):
            raise AuthError(f"authentication failed for provider {self.id}", status=status)
        if status >= 500:
            raise ProviderUnavailable(f"provider {self.id} unavailable (HTTP {status})", status=status)
        detail = _error_message(raw[:4000])
        raise ProviderError(f"provider {self.id} rejected the request: {detail}", status=status)

    # ---------- stream ----------
    async def stream(self, req: ChatRequest, model: str) -> AsyncIterator[StreamEvent]:
        url = f"{self.cfg.base_url.rstrip('/')}/chat/completions"
        text_parts: list[str] = []
        calls: dict[int, _PendingCall] = {}
        usage = Usage()
        finish: str | None = None
        resp_model = ""
        got_any = False
        finished = False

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
                        got_any = True
                        text_parts.append(content)
                        yield TextDelta(content)
                    for tc in delta.get("tool_calls") or []:
                        got_any = True
                        idx = int(tc.get("index") or 0)
                        p = calls.setdefault(idx, _PendingCall())
                        if tc.get("id") and not p.id:
                            p.id = tc["id"]
                        fn = tc.get("function") or {}
                        if fn.get("name"):
                            p.name += fn["name"]
                        if fn.get("arguments"):
                            p.args += fn["arguments"]
                    if choice.get("finish_reason"):
                        finish = choice["finish_reason"]
                        finished = True
        except httpx.TimeoutException as e:
            raise ProviderUnavailable(f"provider {self.id} timed out") from e
        except httpx.TransportError as e:
            raise ProviderUnavailable(f"provider {self.id} connection failed: {type(e).__name__}") from e

        if not finished and not got_any:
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

    def _raise_stream_error(self, err: Any) -> None:
        if isinstance(err, dict):
            msg = _trunc(str(err.get("message") or err))
            marker = f"{err.get('code') or ''} {err.get('type') or ''}".lower()
        else:
            msg = _trunc(str(err))
            marker = msg.lower()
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
