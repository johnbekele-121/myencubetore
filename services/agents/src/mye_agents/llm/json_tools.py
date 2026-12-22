"""JSON tool-calling shim for models without (reliable) native tool calling. Implemented in WP3d.

Wraps any Provider. Tools are described in the system prompt; the model must answer with exactly one JSON
object, either {"tool_calls": [{"name": str, "input": {...}}, ...]} or {"final": "<text>"}. Arguments are
validated against each tool's input_schema; invalid output triggers up to `max_repairs` repair turns.
The wrapped request is sent with tools=[] so the inner provider never sees native tool definitions.
"""

from __future__ import annotations

from collections.abc import AsyncIterator

from .provider import Provider
from .types import ChatRequest, StreamEvent


class JsonToolShim:
    def __init__(self, inner: Provider, *, max_repairs: int = 2) -> None:
        self.inner = inner
        self.id = inner.id
        self.max_repairs = max_repairs

    def stream(self, req: ChatRequest, model: str) -> AsyncIterator[StreamEvent]:
        """Same contract as Provider.stream. Text of a `final` answer is emitted as TextDelta(s);
        tool calls as ToolCallReady with synthesised ids (`json_<n>`); Done carries stop_reason tool_use or end_turn and the
        summed usage of all inner calls including repairs."""
        raise NotImplementedError

    async def list_models(self) -> list[str]:
        return await self.inner.list_models()
