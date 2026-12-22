"""Short, header-free failure reasons that tools turn into ToolError."""

from __future__ import annotations


class FetchError(RuntimeError):
    """A fetch or search failed; the message is short and safe to show to the model."""
