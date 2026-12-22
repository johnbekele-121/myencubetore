"""Provider-neutral LLM layer: types, Provider protocol, wire adapters, JSON tool shim, config."""

from .provider import AuthError, Provider, ProviderError, ProviderUnavailable, ThrottleError, complete
from .types import (
    TIERS,
    Block,
    ChatRequest,
    ChatResponse,
    Done,
    Message,
    StreamEvent,
    TextBlock,
    TextDelta,
    Tier,
    ToolCall,
    ToolCallReady,
    ToolResult,
    ToolSpec,
    Usage,
)

__all__ = [
    "TIERS", "AuthError", "Block", "ChatRequest", "ChatResponse", "Done", "Message", "Provider",
    "ProviderError", "ProviderUnavailable", "StreamEvent", "TextBlock", "TextDelta", "ThrottleError", "Tier",
    "ToolCall", "ToolCallReady", "ToolResult", "ToolSpec", "Usage", "complete",
]
