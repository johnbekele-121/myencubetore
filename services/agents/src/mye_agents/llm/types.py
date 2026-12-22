"""Provider-neutral chat types shared by every adapter, the router and the agent loop.

Adapters translate these to and from a wire protocol (Anthropic Messages, OpenAI Chat Completions).
Nothing here imports a vendor SDK. Only the orchestrator edits this module (phase-1 LOOP rule);
workers that need a new field ask for it.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal

Role = Literal["user", "assistant"]
Tier = Literal["fast", "standard", "deep"]
WireProtocol = Literal["anthropic", "openai"]
ToolMode = Literal["auto", "native", "json"]
StopReason = Literal["end_turn", "tool_use", "max_tokens"]

TIERS: tuple[Tier, ...] = ("fast", "standard", "deep")


# ---------- content blocks ----------
@dataclass(frozen=True, slots=True)
class TextBlock:
    text: str
    type: Literal["text"] = "text"


@dataclass(frozen=True, slots=True)
class ToolCall:
    """A complete tool call requested by the model. `id` is provider-issued or made up by the JSON shim."""

    id: str
    name: str
    input: dict[str, Any]
    type: Literal["tool_call"] = "tool_call"


@dataclass(frozen=True, slots=True)
class ToolResult:
    """Our answer to a ToolCall. `content` is a JSON string (tool output) or an error message."""

    call_id: str
    content: str
    is_error: bool = False
    type: Literal["tool_result"] = "tool_result"


Block = TextBlock | ToolCall | ToolResult


@dataclass(slots=True)
class Message:
    """user messages hold TextBlock/ToolResult; assistant messages hold TextBlock/ToolCall."""

    role: Role
    content: list[Block]

    @staticmethod
    def user(text: str) -> Message:
        return Message("user", [TextBlock(text)])


@dataclass(frozen=True, slots=True)
class ToolSpec:
    name: str
    description: str
    input_schema: dict[str, Any]


@dataclass(slots=True)
class ChatRequest:
    system: str
    messages: list[Message]
    tools: list[ToolSpec] = field(default_factory=list)
    max_tokens: int = 4096
    temperature: float | None = None
    # Hint: the system prompt and tool list are a stable prefix shared across agents. Adapters that
    # support explicit prompt caching (Anthropic cache_control) mark it; others ignore the hint.
    cache_prefix: bool = True
    # "none" keeps the tool definitions (required when the history holds tool calls/results) but forbids
    # new tool calls; used for the forced final summary turn.
    tool_choice: Literal["auto", "none"] = "auto"
    # Opaque caller tags (e.g. {"persona": "market", "run": "r_1"}) for logs, metrics and fakes.
    # Adapters never send them to the provider.
    tags: dict[str, str] = field(default_factory=dict)


# ---------- responses ----------
@dataclass(frozen=True, slots=True)
class Usage:
    input_tokens: int = 0
    output_tokens: int = 0
    cache_read_tokens: int = 0
    cache_write_tokens: int = 0

    @property
    def total(self) -> int:
        return self.input_tokens + self.output_tokens


@dataclass(slots=True)
class ChatResponse:
    content: list[TextBlock | ToolCall]
    stop_reason: StopReason
    usage: Usage = field(default_factory=Usage)
    model: str = ""

    @property
    def text(self) -> str:
        return "".join(b.text for b in self.content if isinstance(b, TextBlock))

    @property
    def tool_calls(self) -> list[ToolCall]:
        return [b for b in self.content if isinstance(b, ToolCall)]


# ---------- streaming ----------
@dataclass(frozen=True, slots=True)
class TextDelta:
    text: str


@dataclass(frozen=True, slots=True)
class ToolCallReady:
    """Emitted once per tool call, when its arguments are complete and parsed."""

    call: ToolCall


@dataclass(frozen=True, slots=True)
class Done:
    """Always the last event of a successful stream; carries the fully assembled response."""

    response: ChatResponse


StreamEvent = TextDelta | ToolCallReady | Done
