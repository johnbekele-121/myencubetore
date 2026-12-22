"""Short, header-free failure reasons that tools turn into ToolError."""

from __future__ import annotations

# One message for every "we will not or cannot reach that host" outcome (resolve failure, non-public
# address, port not allowed): the model must not learn anything about internal names or addresses.
UNREACHABLE = "fetch blocked: host is not reachable or not allowed"


class FetchError(RuntimeError):
    """A fetch or search failed; the message is short and safe to show to the model."""

    def __init__(self, message: str, status: int | None = None) -> None:
        super().__init__(message)
        self.status = status  # upstream HTTP status for search backends, when there was one
