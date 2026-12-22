"""DefaultSearchFactory: native -> configured key (brave/tavily) -> off."""

from __future__ import annotations

from collections.abc import Callable
from contextlib import AbstractContextManager, nullcontext

import httpx
from mye_kit.contracts import Settings

from ..page_cache import PageCache
from ..seams import SEARCH_KEY_NAME, SecretVault, SettingsStore, provider_key_name
from ..tools.registry import Fetcher, Search
from .backends import AnthropicNativeSearch, BraveSearch, OffSearch, TavilySearch
from .fetch import HttpFetcher

OFF_WARNING = "web search is off: research findings will be estimates; add a search key in settings"


class DefaultSearchFactory:
    def __init__(self, settings_store: SettingsStore, vault: SecretVault, page_cache: PageCache,
                 client: httpx.AsyncClient | None = None) -> None:
        self._settings = settings_store
        self._vault = vault
        self._cache = page_cache
        self._client = client

    def _provider_key(
        self, user_id: str, provider_id: str
    ) -> Callable[[], AbstractContextManager[str]] | None:
        """A per-request key resolver for a provider: the vault for saved keys, else the provider's own
        config secret (environment autodetection, e.g. ANTHROPIC_API_KEY with nothing saved)."""
        name = provider_key_name(provider_id)
        if self._vault.has(user_id, name):
            return lambda: self._vault.resolve(user_id, name)
        configs = getattr(self._settings, "provider_configs", None)
        if configs is None:
            return None
        cfg = next((c for c in configs(user_id) if c.id == provider_id), None)
        if cfg is None or not cfg.api_key:
            return None
        secret = cfg.api_key
        return lambda: nullcontext(secret.reveal())

    def _native(self, user_id: str, s: Settings) -> AnthropicNativeSearch | None:
        # the research tiers (deep, then standard) decide which provider would run the search
        for route in (s.tiers.deep, s.tiers.standard):
            prov = next((p for p in s.providers if p.id == route.provider_id), None)
            if prov is None or prov.protocol != "anthropic":
                continue
            resolver = self._provider_key(user_id, prov.id)
            if resolver is None:
                continue
            return AnthropicNativeSearch(prov.base_url, resolver, route.model, self._client)
        return None

    def build(self, user_id: str) -> tuple[Search, Fetcher, str]:
        s: Settings = self._settings.load(user_id)
        fetcher = HttpFetcher(self._cache, self._client)
        want = s.search.backend
        unset = s.source.search != "saved"  # env/default: no explicit user choice
        if want == "off" and not unset:
            return OffSearch(), fetcher, "off"
        if want == "native" or unset:
            native = self._native(user_id, s)
            if native is not None:
                return native, fetcher, "native"
        if self._vault.has(user_id, SEARCH_KEY_NAME):
            def resolver() -> AbstractContextManager[str]:
                return self._vault.resolve(user_id, SEARCH_KEY_NAME)

            # the key's vendor is the saved choice; native/unset with a stored key defaults to brave
            if want == "tavily":
                return TavilySearch(resolver, self._client), fetcher, "tavily"
            return BraveSearch(resolver, self._client), fetcher, "brave"
        return OffSearch(), fetcher, "off"

    def startup_warning(self, user_id: str) -> str | None:
        _, _, backend = self.build(user_id)
        return OFF_WARNING if backend == "off" else None
