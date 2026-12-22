"""Phase-3 seams written by the orchestrator.

Workers implement these; signatures change only via the orchestrator.

- SecretVault (WP2, mye_agents.vault): encrypted secrets; plaintext only inside `resolve()`.
- SettingsStore (WP3, mye_agents.settings): saved settings with env/default fallback.
- SearchFactory (WP4, mye_agents.search): builds the Search/Fetcher pair for a run from settings.
"""

from __future__ import annotations

from collections.abc import Callable
from contextlib import AbstractContextManager
from typing import Protocol

from mye_kit.contracts import Settings

from .tools.registry import Fetcher, Search


class SecretVault(Protocol):
    def put(self, user_id: str, name: str, plaintext: str) -> str:
        """Encrypt and store; returns the display hint: the last 4 characters for API keys of 12+
        characters, otherwise "" (short keys and header values get no hint)."""
        ...

    def delete(self, user_id: str, name: str) -> None: ...

    def has(self, user_id: str, name: str) -> bool: ...

    def last4(self, user_id: str, name: str) -> str | None: ...

    def names(self, user_id: str, prefix: str = "") -> list[str]:
        """Secret names (never values) starting with prefix."""
        ...

    def delete_prefix(self, user_id: str, prefix: str) -> int:
        """Delete every secret whose name starts with prefix (e.g. a provider's key and all its headers)."""
        ...

    def resolve(self, user_id: str, name: str) -> AbstractContextManager[str]:
        """`with vault.resolve(u, "provider:anthropic") as key:` — plaintext exists only inside the block.
        Raises KeyError if absent.

        Long-lived objects (provider adapters, search backends) hold a resolver, never the plaintext,
        and resolve once per outgoing request.
        """
        ...


# Secret names used across WPs (one vault namespace per user).
def provider_key_name(provider_id: str) -> str:
    return f"provider:{provider_id}"


def provider_header_name(provider_id: str, header: str) -> str:
    return f"provider:{provider_id}:header:{header.lower()}"


SEARCH_KEY_NAME = "search:key"


class SettingsStore(Protocol):
    def load(self, user_id: str) -> Settings:
        """Effective settings: saved > env autodetect > defaults.

        Returns mye_kit.contracts.Settings (the read model; it never contains keys).
        """
        ...

    def subscribe(self, fn: Callable[[str], None]) -> Callable[[], None]:
        """Call fn(user_id) synchronously, after the change is committed, on the thread that saved it
        (the server's event loop). fn must be quick and must not raise. Returns an unsubscribe function."""
        ...


class SearchFactory(Protocol):
    def build(self, user_id: str) -> tuple[Search, Fetcher, str]:
        """Returns (search, fetcher, backend_name) for a run; backend_name in native|brave|tavily|off."""
        ...


__all__ = [
    "SEARCH_KEY_NAME",
    "SearchFactory",
    "SecretVault",
    "SettingsStore",
    "provider_header_name",
    "provider_key_name",
]
