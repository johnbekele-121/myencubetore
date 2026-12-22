"""DefaultSearchFactory: native -> configured key (brave/tavily) -> off.

One `HttpFetcher` (own client, per-host locks) is shared by every run. The stored search key's vendor
is only known when the saved backend is `brave` or `tavily`; with `native` (or nothing saved) a stored
key is never used, so a key is never sent to the wrong vendor.
"""

from __future__ import annotations

import logging
from collections.abc import Callable, Mapping
from contextlib import AbstractContextManager, nullcontext
from typing import Any, Protocol

import httpx
from mye_kit.contracts import Settings

from ..page_cache import PageCache
from ..seams import SEARCH_KEY_NAME, SecretVault, SettingsStore, provider_key_name
from ..tools.registry import Fetcher, Search
from .backends import AnthropicNativeSearch, BraveSearch, OffSearch, TavilySearch
from .fetch import HttpFetcher

OFF_WARNING = "web search is off: research findings will be estimates; add a search key in settings"
_log = logging.getLogger(__name__)


class SearchBudget(Protocol):
    """Token accounting for native search, which spends model tokens outside the router's calls."""

    def check(self, user_id: str) -> None: ...  # raises router.BudgetExceeded when the daily budget is spent
    def record(self, user_id: str, tokens: int) -> None: ...


class RouterBudget:
    """SearchBudget over a Router's token budget (same counter and limit as its own calls).

    The router exposes no public accessor for its budget, so this reads `Router._budget` (a `TokenBudget`) and
    `Router._limit()`; swap these two lines for public methods if the router grows them.
    """

    def __init__(self, router: Callable[[], Any]) -> None:
        self._router = router

    def check(self, user_id: str) -> None:
        from ..router import BudgetExceeded

        r = self._router()
        limit = r._limit()
        if limit > 0 and r._budget.used(user_id) >= limit:
            raise BudgetExceeded(f"daily token budget of {limit} reached")

    def record(self, user_id: str, tokens: int) -> None:
        if tokens > 0:
            self._router()._budget.add(user_id, tokens)


class DefaultSearchFactory:
    def __init__(self, settings_store: SettingsStore, vault: SecretVault, page_cache: PageCache,
                 client: httpx.AsyncClient | None = None, budget: SearchBudget | None = None) -> None:
        self._settings = settings_store
        self._vault = vault
        self._cache = page_cache
        self._client = client
        self._budget = budget
        self._fetcher = HttpFetcher(page_cache, client)  # shared: bounded lock dict, one private client
        self._dead: set[tuple[str, ...]] = set()  # native endpoints that rejected web search

    def _provider_key(
        self, user_id: str, provider_id: str
    ) -> Callable[[], AbstractContextManager[str]] | None:
        """A per-request key resolver for a provider: the vault for saved keys, else the provider's own
        config secret (environment autodetection, e.g. ANTHROPIC_API_KEY with nothing saved)."""
        name = provider_key_name(provider_id)
        if self._vault.has(user_id, name):
            return lambda: self._vault.resolve(user_id, name)
        cfg = self._provider_cfg(user_id, provider_id)
        if cfg is None or not cfg.api_key:
            return None
        secret = cfg.api_key
        return lambda: nullcontext(secret.reveal())

    def _provider_cfg(self, user_id: str, provider_id: str) -> Any:
        configs = getattr(self._settings, "provider_configs", None)
        if configs is None:
            return None
        return next((c for c in configs(user_id) if c.id == provider_id), None)

    def _key_backend(self, user_id: str, want: str) -> Search | None:
        """Brave/Tavily over the stored key; only when the saved choice names the vendor."""
        if want not in ("brave", "tavily") or not self._vault.has(user_id, SEARCH_KEY_NAME):
            return None

        def resolver() -> AbstractContextManager[str]:
            return self._vault.resolve(user_id, SEARCH_KEY_NAME)

        if want == "tavily":
            return TavilySearch(resolver, self._client)
        return BraveSearch(resolver, self._client)

    def _native(self, user_id: str, s: Settings, fallback: Search | None) -> AnthropicNativeSearch | None:
        # the research tiers (deep, then standard) decide which provider would run the search
        for route in (s.tiers.deep, s.tiers.standard):
            prov = next((p for p in s.providers if p.id == route.provider_id), None)
            if prov is None or prov.protocol != "anthropic":
                continue
            resolver = self._provider_key(user_id, prov.id)
            if resolver is None:
                continue
            cfg = self._provider_cfg(user_id, prov.id)
            headers: Mapping[str, str] = cfg.headers if cfg is not None else {}
            return self._make_native(user_id, prov, route.model, resolver, headers, fallback)
        return None

    def _make_native(self, user_id: str, prov: Any, model: str,
                     resolver: Callable[[], AbstractContextManager[str]], headers: Mapping[str, str],
                     fallback: Search | None) -> AnthropicNativeSearch:
        ident = (user_id, prov.id, prov.base_url, model)
        budget = self._budget
        return AnthropicNativeSearch(
            prov.base_url, resolver, model, self._client, headers=headers,
            precheck=(lambda: budget.check(user_id)) if budget else None,
            on_usage=(lambda n: budget.record(user_id, n)) if budget else None,
            fallback=fallback, disabled=ident in self._dead, on_disable=lambda: self._dead.add(ident))

    def build(self, user_id: str) -> tuple[Search, Fetcher, str]:
        s: Settings = self._settings.load(user_id)
        fetcher = self._fetcher
        want = s.search.backend
        unset = s.source.search != "saved"  # env/default: no explicit user choice
        if want == "off" and not unset:
            return OffSearch(), fetcher, "off"
        if want == "native" or unset:
            native = self._native(user_id, s, None)
            if native is not None:
                return native, fetcher, "native"
            return OffSearch(), fetcher, "off"
        keyed = self._key_backend(user_id, want)
        if keyed is not None:
            return keyed, fetcher, want
        return OffSearch(), fetcher, "off"

    def startup_warning(self, user_id: str) -> str | None:
        _, _, backend = self.build(user_id)
        return OFF_WARNING if backend == "off" else None
