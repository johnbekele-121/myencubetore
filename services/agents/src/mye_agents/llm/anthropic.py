"""Anthropic Messages API adapter (also Anthropic-compatible proxies). Streaming, no SDK."""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from typing import Any

import httpx
from mye_kit.redact import redact

from . import http as _http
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

_VERSION = "2023-06-01"
_STOP: dict[str, StopReason] = {
    "end_turn": "end_turn",
    "stop_sequence": "end_turn",
    "pause_turn": "end_turn",
    "refusal": "end_turn",
    "tool_use": "tool_use",
    "max_tokens": "max_tokens",
}
_MAX_MODEL_PAGES = 5
MAX_TEXT_CHARS = 400_000
MAX_TOOL_ARG_CHARS = 200_000


def _trunc(s: str, n: int = 300) -> str:
    """Provider-supplied text is redacted (before cutting, so a secret is never split) then clipped."""
    return redact(s)[:n]


def _map_message(m: Message) -> dict[str, Any]:
    blocks: list[dict[str, Any]] = []
    for b in m.content:
        if isinstance(b, TextBlock):
            if b.text:
                blocks.append({"type": "text", "text": b.text})
        elif isinstance(b, ToolCall):
            blocks.append({"type": "tool_use", "id": b.id, "name": b.name, "input": b.input})
        elif isinstance(b, ToolResult):
            blocks.append(
                {
                    "type": "tool_result",
                    "tool_use_id": b.call_id,
                    "content": b.content,
                    "is_error": b.is_error,
                }
            )
    return {"role": m.role, "content": blocks}


def build_body(req: ChatRequest, model: str) -> dict[str, Any]:
    body: dict[str, Any] = {"model": model, "max_tokens": req.max_tokens, "stream": True}
    if req.temperature is not None:
        body["temperature"] = req.temperature
    if req.system:
        block: dict[str, Any] = {"type": "text", "text": req.system}
        if req.cache_prefix:
            block["cache_control"] = {"type": "ephemeral"}
        body["system"] = [block]
    if req.tools:
        tools = [
            {"name": t.name, "description": t.description, "input_schema": t.input_schema} for t in req.tools
        ]
        if req.cache_prefix:
            tools[-1]["cache_control"] = {"type": "ephemeral"}
        body["tools"] = tools
        if req.tool_choice == "none":
            body["tool_choice"] = {"type": "none"}
    body["messages"] = [_map_message(m) for m in req.messages]
    return body


class AnthropicProvider:
    def __init__(self, cfg: ProviderConfig, client: httpx.AsyncClient | None = None) -> None:
        self.id = cfg.id
        self.cfg = cfg
        self._client = client  # None -> llm.http.shared_client()

    # ---- helpers ----
    def _http(self) -> httpx.AsyncClient:
        return self._client if self._client is not None else _http.shared_client()

    def _url(self, path: str) -> str:
        base = self.cfg.base_url.rstrip("/")
        if base.endswith("/v1"):
            base = base[:-3]
        return f"{base}/v1/{path}"

    def _headers(self) -> dict[str, str]:
        h = {
            "anthropic-version": _VERSION,
            "content-type": "application/json",
            "accept": "text/event-stream",
        }
        if self.cfg.api_key is not None:
            h["x-api-key"] = self.cfg.api_key.reveal()
        h.update(self.cfg.headers)
        return h

    def _raise_http(self, status: int, headers: httpx.Headers, body: bytes) -> None:
        msg = ""
        try:
            data = json.loads(body)
            err = data.get("error") if isinstance(data, dict) else None
            if isinstance(err, dict):
                msg = str(err.get("message", ""))
        except ValueError:
            pass
        if status in (429, 529):
            ra: float | None = None
            raw = headers.get("retry-after")
            if raw is not None:
                try:
                    ra = float(raw)
                except ValueError:
                    ra = None
            raise ThrottleError(
                _trunc(msg) or f"provider {self.id} throttled ({status})", status=status, retry_after=ra
            )
        if status in (401, 403):
            raise AuthError(f"authentication failed for provider {self.id}", status=status)
        if 500 <= status <= 599:
            raise ProviderUnavailable(f"provider {self.id} unavailable ({status})", status=status)
        if status == 408:
            raise ProviderUnavailable(f"provider {self.id} timed out ({status})", status=status)
        low = msg.lower()
        if status != 404 and "model" in low and ("not found" in low or "does not exist" in low):
            status = 404  # unknown model: the router skips to the next candidate
        raise ProviderError(
            _trunc(redact(msg)) or f"provider {self.id} rejected the request ({status})", status=status
        )

    # ---- streaming ----
    async def stream(self, req: ChatRequest, model: str) -> AsyncIterator[StreamEvent]:  # type: ignore[override]
        client = self._http()
        try:
            async with client.stream(
                "POST",
                self._url("messages"),
                headers=self._headers(),
                content=json.dumps(build_body(req, model)),
                timeout=self.cfg.timeout_s,
            ) as resp:
                if resp.status_code >= 400:
                    body = await resp.aread()
                    self._raise_http(resp.status_code, resp.headers, body)
                async for ev in self._parse(resp, model):
                    yield ev
        except httpx.TimeoutException as e:
            raise ProviderUnavailable(f"timeout talking to provider {self.id}") from e
        except httpx.TransportError as e:
            raise ProviderUnavailable(f"connection error talking to provider {self.id}") from e

    async def _parse(self, resp: httpx.Response, model: str) -> AsyncIterator[StreamEvent]:
        blocks: dict[int, dict[str, Any]] = {}  # index -> {kind,text|id,name,json}
        order: list[int] = []
        results: dict[int, TextBlock | ToolCall] = {}
        raw_in = out_tok = cache_r = cache_w = 0
        text_chars = 0
        stop: StopReason = "end_turn"
        resp_model = model

        async for sse in _http.iter_sse(resp):
            try:
                d = json.loads(sse.data) if sse.data else {}
            except ValueError:
                continue
            if not isinstance(d, dict):
                continue
            t = d.get("type") or sse.event
            if t == "ping":
                continue
            if t == "error":
                err = d.get("error") or {}
                msg = _trunc(str(err.get("message", "stream error")))
                if err.get("type") in ("overloaded_error", "rate_limit_error"):
                    raise ThrottleError(msg)
                raise ProviderError(msg)
            if t == "message_start":
                m = d.get("message") or {}
                u = m.get("usage") or {}
                raw_in = int(u.get("input_tokens") or 0)
                out_tok = int(u.get("output_tokens") or 0)
                cache_r = int(u.get("cache_read_input_tokens") or 0)
                cache_w = int(u.get("cache_creation_input_tokens") or 0)
                resp_model = m.get("model") or model
            elif t == "content_block_start":
                i = int(d.get("index", 0))
                cb = d.get("content_block") or {}
                if cb.get("type") == "text":
                    blocks[i] = {"kind": "text", "text": []}
                    order.append(i)
                    if cb.get("text"):
                        text_chars += len(cb["text"])
                        if text_chars > MAX_TEXT_CHARS:
                            raise ProviderError("response too large")
                        blocks[i]["text"].append(cb["text"])
                        yield TextDelta(cb["text"])
                elif cb.get("type") == "tool_use":
                    blocks[i] = {
                        "kind": "tool",
                        "id": cb.get("id", ""),
                        "name": cb.get("name", ""),
                        "json": [],
                    }
                    order.append(i)
            elif t == "content_block_delta":
                i = int(d.get("index", 0))
                b = blocks.get(i)
                delta = d.get("delta") or {}
                if b is None:
                    continue
                if delta.get("type") == "text_delta" and b["kind"] == "text":
                    txt = delta.get("text", "")
                    text_chars += len(txt)
                    if text_chars > MAX_TEXT_CHARS:
                        raise ProviderError("response too large")
                    b["text"].append(txt)
                    if txt:
                        yield TextDelta(txt)
                elif delta.get("type") == "input_json_delta" and b["kind"] == "tool":
                    piece = delta.get("partial_json", "")
                    b["size"] = b.get("size", 0) + len(piece)
                    if b["size"] > MAX_TOOL_ARG_CHARS:
                        raise ProviderError("response too large")
                    b["json"].append(piece)
            elif t == "content_block_stop":
                i = int(d.get("index", 0))
                b = blocks.get(i)
                if b is None:
                    continue
                if b["kind"] == "text":
                    joined = "".join(b["text"])
                    if joined:
                        results[i] = TextBlock(joined)
                else:
                    raw = "".join(b["json"]) or "{}"
                    try:
                        parsed = json.loads(raw)
                        if not isinstance(parsed, dict):
                            raise ValueError("not an object")
                    except ValueError:
                        parsed = {"__invalid_json__": raw[:2000]}
                    call = ToolCall(b["id"], b["name"], parsed)
                    results[i] = call
                    yield ToolCallReady(call)
                blocks[i] = {"kind": "done"}
            elif t == "message_delta":
                sr = (d.get("delta") or {}).get("stop_reason")
                if sr:
                    stop = _STOP.get(sr, "end_turn")
                u = d.get("usage") or {}
                if u.get("output_tokens") is not None:
                    out_tok = int(u["output_tokens"])
                if u.get("input_tokens"):
                    raw_in = int(u["input_tokens"])
                if u.get("cache_read_input_tokens"):
                    cache_r = int(u["cache_read_input_tokens"])
                if u.get("cache_creation_input_tokens"):
                    cache_w = int(u["cache_creation_input_tokens"])
            elif t == "message_stop":
                content = [results[i] for i in order if i in results]
                # input_tokens means total prompt tokens (cache fields are reported separately too)
                total_in = raw_in + cache_r + cache_w
                usage = Usage(total_in, out_tok, cache_r, cache_w)
                yield Done(ChatResponse(content, stop, usage, resp_model))
                return
        raise ProviderUnavailable("stream ended early")

    # ---- models ----
    async def list_models(self) -> list[str]:
        client = self._http()
        ids: list[str] = []
        headers = {k: v for k, v in self._headers().items() if k != "accept"}
        after: str | None = None
        try:
            for _ in range(_MAX_MODEL_PAGES):
                params: dict[str, str] = {"limit": "100"}
                if after:
                    params["after_id"] = after
                r = await client.get(self._url("models"), headers=headers, params=params)
                if r.status_code >= 400:
                    self._raise_http(r.status_code, r.headers, r.content)
                try:
                    data = r.json()
                    ids.extend(str(m["id"]) for m in data.get("data", []) if "id" in m)
                except (ValueError, AttributeError, TypeError) as e:
                    raise ProviderError(f"provider {self.id} returned an invalid models listing") from e
                after = data.get("last_id")
                if not (data.get("has_more") and after):
                    break
        except httpx.TimeoutException as e:
            raise ProviderUnavailable(f"timeout talking to provider {self.id}") from e
        except httpx.TransportError as e:
            raise ProviderUnavailable(f"connection error talking to provider {self.id}") from e
        return ids
