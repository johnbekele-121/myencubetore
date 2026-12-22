"""The Provider protocol every wire adapter implements, plus the error taxonomy the router relies on."""

from __future__ import annotations

from collections.abc import AsyncIterator
from typing import Protocol, runtime_checkable

from .types import ChatRequest, ChatResponse, Done, StreamEvent


class ProviderError(RuntimeError):
    """Non-retryable provider failure (bad request, malformed stream, exhausted JSON repairs)."""

    code = "provider"

    def __init__(self, message: str, *, status: int | None = None) -> None:
        super().__init__(message)
        self.status = status


class ThrottleError(ProviderError):
    """HTTP 429/529 or an overloaded/rate-limit error body. The router backs off, then falls back."""

    def __init__(self, message: str, *, status: int | None = None, retry_after: float | None = None) -> None:
        super().__init__(message, status=status)
        self.retry_after = retry_after


class AuthError(ProviderError):
    """HTTP 401/403. Never retried; never includes the key in the message."""


class ProviderUnavailable(ProviderError):
    """Connection errors, timeouts and 5xx other than 529. Retryable like a throttle, without retry_after."""


@runtime_checkable
class Provider(Protocol):
    """One configured endpoint (protocol + base URL + key). Stateless apart from the shared HTTP client."""

    id: str

    def stream(self, req: ChatRequest, model: str) -> AsyncIterator[StreamEvent]:
        """Async generator: zero or more TextDelta / ToolCallReady, then exactly one Done.

        Raises ThrottleError / ProviderUnavailable / AuthError / ProviderError. Implementations must not
        buffer the whole response body; parse the stream incrementally.
        """
        ...

    async def list_models(self) -> list[str]:
        """Model ids from the endpoint's /models listing (used by settings 'Test connection')."""
        ...


async def complete(provider: Provider, req: ChatRequest, model: str) -> ChatResponse:
    """Drain a stream and return the assembled response."""
    async for ev in provider.stream(req, model):
        if isinstance(ev, Done):
            return ev.response
    raise ProviderError("stream ended without a Done event")
