"""Phase-3 seams written by the orchestrator.

Workers implement these; signatures change only via the orchestrator.

- SecretVault (WP2, mye_agents.vault): encrypted secrets; plaintext only inside `resolve()`.
- SettingsStore (WP3, mye_agents.settings): saved settings with env/default fallback.
- SearchFactory (WP4, mye_agents.search): builds the Search/Fetcher pair for a run from settings.
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import AbstractContextManager
from typing import Any, Protocol

from .tools.registry import Fetcher, Search


class SecretVault(Protocol):
    def put(self, user_id: str, name: str, plaintext: str) -> str:
        """Encrypt and store; returns last4 for display."""
        ...

    def delete(self, user_id: str, name: str) -> None: ...

    def has(self, user_id: str, name: str) -> bool: ...

    def last4(self, user_id: str, name: str) -> str | None: ...

    def resolve(self, user_id: str, name: str) -> AbstractContextManager[str]:
        """`with vault.resolve(u, "provider:anthropic") as key:` — plaintext exists only inside the block.
        Raises KeyError if absent."""
        ...


# Secret names used across WPs (one vault namespace per user).
def provider_key_name(provider_id: str) -> str:
    return f"provider:{provider_id}"


def provider_header_name(provider_id: str, header: str) -> str:
    return f"provider:{provider_id}:header:{header.lower()}"


SEARCH_KEY_NAME = "search:key"


class SettingsStore(Protocol):
    def load(self, user_id: str) -> Any:
        """Effective settings: saved > env autodetect > defaults.

        Returns mye_kit.contracts.Settings (the read model; it never contains keys).
        """
        ...

    def subscribe(self, fn: Any) -> None:
        """Call fn(user_id) after any saved change (router hot-reload, search rebuild)."""
        ...


class SearchFactory(Protocol):
    def build(self, user_id: str) -> tuple[Search, Fetcher, str]:
        """Returns (search, fetcher, backend_name) for a run; backend_name in native|brave|tavily|off."""
        ...


__all__ = [
    "SEARCH_KEY_NAME",
    "Iterator",
    "SearchFactory",
    "SecretVault",
    "SettingsStore",
    "provider_header_name",
    "provider_key_name",
]
