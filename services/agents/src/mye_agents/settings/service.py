"""SettingsService: saved settings (agents.db + vault) over env autodetect over routing.yaml defaults.

Implements `seams.SettingsStore`. Keys and secret header values only ever go to the vault; the read model
(`mye_kit.contracts.Settings`) carries last4 / hasKey and header names, never values.
Writes are synchronous and tiny (SQLite); `subscribe` callbacks run after each committed change.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import threading
from collections.abc import Callable, Mapping
from typing import Any
from urllib.parse import urlsplit

import httpx
from mye_kit.contracts import (
    Limits,
    ModelInfo,
    Provider,
    ProviderStatus,
    ProviderTestResult,
    ProviderWrite,
    Search,
    SearchWrite,
    Settings,
    SettingsSource,
    TierMap,
    TierRef,
    TierRoute,
    utcnow,
)
from pydantic import ValidationError

from ..agents_db import AgentsDb
from ..llm.config import ModelPrice, ProviderConfig, from_env
from ..llm.http import shared_client
from ..llm.types import TIERS, Tier
from ..seams import SEARCH_KEY_NAME, SecretVault, provider_header_name, provider_key_name
from .lazy import LazyHeaders, VaultSecret
from .probe import probe

log = logging.getLogger(__name__)

MAX_PROVIDERS = 10
LOCAL_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})
FORBIDDEN_HEADERS = frozenset({"host", "content-length", "transfer-encoding", "connection"})
_PRINTABLE = frozenset(chr(c) for c in range(0x20, 0x7F))
PLACEHOLDER = "none"  # TierRoute needs a provider id and model even when nothing is configured


class SettingsError(Exception):
    """Carries an HTTP status (404, 409, 422) and user-facing messages."""

    def __init__(self, status: int, *messages: str) -> None:
        super().__init__("; ".join(messages))
        self.status = status
        self.messages = list(messages)


def validate_base_url(raw: str) -> str:
    """https, or http only for localhost / 127.0.0.1 / ::1 exactly. No credentials, query or fragment.
    Returns the URL without a trailing slash."""
    url = raw.strip()
    try:
        parts = urlsplit(url)
        host = parts.hostname
        parts.port  # noqa: B018 - raises ValueError on a bad port
    except ValueError:
        raise SettingsError(422, "baseUrl: not a valid URL") from None
    if parts.scheme not in ("http", "https") or not host:
        raise SettingsError(422, "baseUrl: must be an https URL")
    if parts.scheme == "http" and host not in LOCAL_HOSTS:
        raise SettingsError(422, "baseUrl: http is allowed only for localhost, 127.0.0.1 or ::1")
    if parts.username is not None or parts.password is not None:
        raise SettingsError(422, "baseUrl: must not contain credentials")
    if parts.query or parts.fragment:
        raise SettingsError(422, "baseUrl: must not contain a query or fragment")
    return url.rstrip("/")


def _price_map(models: list[ModelInfo]) -> dict[str, ModelPrice]:
    return {
        m.id: ModelPrice(input=m.price_in, output=m.price_out)
        for m in models
        if m.price_in is not None and m.price_out is not None
    }


class SettingsService:
    def __init__(
        self,
        db: AgentsDb,
        vault: SecretVault,
        env: Mapping[str, str],
        routing: Mapping[str, Any],
        *,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        self._db = db
        self._vault = vault
        self._env = env
        self.routing = routing
        self._http = http_client
        self._subs: list[Callable[[str], Any]] = []
        self._lock = threading.RLock()

    # ---------- SettingsStore ----------
    @property
    def db(self) -> AgentsDb:
        """The shared AgentsDb (budget and run usage use the same connection)."""
        return self._db

    def subscribe(self, fn: Callable[[str], None]) -> Callable[[], None]:
        """fn(user_id) runs synchronously after a committed change, on the saving thread.
        Returns an unsubscribe function."""
        self._subs.append(fn)

        def unsubscribe() -> None:
            with contextlib.suppress(ValueError):
                self._subs.remove(fn)

        return unsubscribe

    def _notify(self, user_id: str) -> None:
        for fn in list(self._subs):
            try:
                fn(user_id)
            except Exception:
                log.exception("settings subscriber failed")

    def load(self, user_id: str) -> Settings:
        saved = self._saved_providers(user_id)
        env_cfgs = self._env_configs() if not saved else []
        providers = (
            [self._read_provider(user_id, e) for e in saved]
            if saved
            else [self._read_env_provider(c) for c in env_cfgs]
        )
        configs = self._saved_configs(user_id, saved) if saved else env_cfgs
        tiers_saved = self._load_tiers(user_id)
        limits_saved = self._section(user_id, "limits")
        search_saved = self._section(user_id, "search")
        env_limits = self._env_limits()
        limits = (
            Limits.model_validate(limits_saved) if limits_saved else (env_limits or self._default_limits())
        )
        search = self._read_search(user_id, search_saved)
        return Settings(
            providers=providers,
            tiers=tiers_saved or self._default_tiers(configs),
            limits=limits,
            search=search,
            source=SettingsSource(
                providers="saved" if saved else ("env" if env_cfgs else "default"),
                tiers="saved" if tiers_saved else "default",
                limits="saved" if limits_saved else ("env" if env_limits else "default"),
                search="saved" if search_saved else "default",
            ),
        )

    # ---------- for the router ----------
    @property
    def vault(self) -> SecretVault:
        """The vault holding provider and search keys (shared with the search factory)."""
        return self._vault

    def provider_configs(self, user_id: str) -> list[ProviderConfig]:
        saved = self._saved_providers(user_id)
        return self._saved_configs(user_id, saved) if saved else self._env_configs()

    def router_config(self, user_id: str) -> tuple[list[ProviderConfig], TierMap | None, Limits | None]:
        """(providers, saved tier map or None, saved limits or None) for `Router.reconfigure`."""
        limits = self._section(user_id, "limits")
        return (
            self.provider_configs(user_id),
            self._load_tiers(user_id),
            Limits.model_validate(limits) if limits else None,
        )

    # ---------- storage ----------
    def _section(self, user_id: str, section: str) -> Any:
        rows = self._db.execute("SELECT json FROM settings WHERE user_id=? AND section=?", (user_id, section))
        return json.loads(str(rows[0][0])) if rows else None

    def _save(self, user_id: str, section: str, value: Any) -> None:
        self._db.execute(
            "INSERT INTO settings (user_id, section, json, updated_at) VALUES (?,?,?,?) "
            "ON CONFLICT(user_id, section) DO UPDATE SET json=excluded.json, updated_at=excluded.updated_at",
            (user_id, section, json.dumps(value, separators=(",", ":")), utcnow()),
        )

    def _drop(self, user_id: str, section: str) -> None:
        self._db.execute("DELETE FROM settings WHERE user_id=? AND section=?", (user_id, section))

    def _saved_providers(self, user_id: str) -> list[dict[str, Any]]:
        raw = self._section(user_id, "providers")
        return list(raw) if raw else []

    def _load_tiers(self, user_id: str) -> TierMap | None:
        raw = self._section(user_id, "tiers")
        return TierMap.model_validate(raw) if raw else None

    # ---------- env + defaults ----------
    def _env_configs(self) -> list[ProviderConfig]:
        try:
            return from_env(self._env, self.routing)
        except ValueError as e:
            log.warning("ignoring invalid LLM environment: %s", e)
            return []

    def _env_limits(self) -> Limits | None:
        base = self._default_limits()
        found: dict[str, int] = {}
        for var, field in (("MYE_MAX_CONCURRENCY", "max_concurrency"), ("MYE_MAX_RUNS", "max_runs")):
            with contextlib.suppress(ValueError):
                found[field] = int(self._env.get(var, ""))
        if not found:
            return None
        try:
            return Limits(**{**base.model_dump(), **found})
        except ValidationError:
            return None

    def _default_limits(self) -> Limits:
        budget = int((self.routing.get("budget") or {}).get("dailyTokensPerUser", 0) or 0)
        return Limits(daily_token_budget=budget)

    def _default_tiers(self, configs: list[ProviderConfig]) -> TierMap:
        routes: dict[str, TierRoute] = {}
        for tier in TIERS:
            cands = [(c.id, m) for c in configs if (m := c.model_for(tier))]
            if cands:
                routes[tier] = TierRoute(
                    provider_id=cands[0][0],
                    model=cands[0][1],
                    fallbacks=[TierRef(provider_id=p, model=m) for p, m in cands[1:4]],
                )
            else:
                routes[tier] = TierRoute(provider_id=PLACEHOLDER, model=PLACEHOLDER, fallbacks=[])
        return TierMap(**routes)

    def _routing_price(self, model: str) -> tuple[float, float] | None:
        p = (self.routing.get("prices") or {}).get(model)
        return (float(p["in"]), float(p["out"])) if p else None

    def _with_default_prices(self, models: list[ModelInfo]) -> list[ModelInfo]:
        out = []
        for m in models:
            if m.price_in is None and m.price_out is None and (p := self._routing_price(m.id)):
                m = m.model_copy(update={"price_in": p[0], "price_out": p[1]})
            out.append(m)
        return out

    # ---------- read models ----------
    def _read_env_provider(self, cfg: ProviderConfig) -> Provider:
        ids = list(dict.fromkeys(m for t in TIERS if (m := cfg.model_for(t))))
        models = self._with_default_prices([ModelInfo(id=i, tools="unknown", streaming=True) for i in ids])
        last4 = cfg.api_key.last4 if cfg.api_key else ""
        return Provider(
            id=cfg.id,
            name=cfg.id,
            protocol=cfg.protocol,
            base_url=cfg.base_url[:300],
            has_key=bool(cfg.api_key),
            key_last4=last4 or None,
            models=models,
            tool_mode=cfg.tool_mode,
        )

    def _read_provider(self, user_id: str, e: dict[str, Any]) -> Provider:
        pid = e["id"]
        has = self._vault.has(user_id, provider_key_name(pid))
        models = [ModelInfo.model_validate(m) for m in e.get("models", [])]
        status = ProviderStatus.model_validate(e["status"]) if e.get("status") else None
        return Provider(
            id=pid,
            name=e["name"],
            protocol=e["protocol"],
            base_url=e["baseUrl"],
            has_key=has,
            key_last4=(self._vault.last4(user_id, provider_key_name(pid)) if has else None) or None,
            headers=list(e.get("headers") or []) or None,
            models=self._with_default_prices(models),
            tool_mode=e.get("toolMode", "auto"),
            status=status,
        )

    def _read_search(self, user_id: str, saved: Any) -> Search:
        backend = (saved or {}).get("backend", "native")
        has = self._vault.has(user_id, SEARCH_KEY_NAME)
        return Search(
            backend=backend,
            has_key=has,
            key_last4=(self._vault.last4(user_id, SEARCH_KEY_NAME) if has else None) or None,
        )

    # ---------- configs for saved providers ----------
    def _default_models(self, e: dict[str, Any]) -> dict[Tier, str]:
        """tier -> model for a saved provider with no saved tier map: routing.yaml defaults when the id and
        protocol match one, else the first known model for every tier."""
        d = (self.routing.get("defaults") or {}).get(e["id"])
        if d and d.get("protocol") == e["protocol"]:
            return {t: str((d.get("models") or {}).get(t, "")) for t in TIERS}
        first = (e.get("models") or [{}])[0].get("id", "")
        return {t: first for t in TIERS}

    def _saved_configs(self, user_id: str, saved: list[dict[str, Any]]) -> list[ProviderConfig]:
        out = []
        for e in saved:
            pid = e["id"]
            models = [ModelInfo.model_validate(m) for m in e.get("models", [])]
            tool_mode = e.get("toolMode", "auto")
            if (
                tool_mode == "auto"
                and models
                and not any(m.tools == "native" for m in models)
                and any(m.tools == "json" for m in models)
            ):
                tool_mode = "json"  # the connection test found no native tool support
            host = urlsplit(e["baseUrl"]).hostname or ""
            names = list(e.get("headers") or [])
            out.append(
                ProviderConfig(
                    id=pid,
                    protocol=e["protocol"],
                    base_url=e["baseUrl"].rstrip("/"),
                    api_key=VaultSecret(self._vault, user_id, pid)
                    if self._vault.has(user_id, provider_key_name(pid))
                    else None,
                    models=self._default_models(e),
                    tool_mode=tool_mode,
                    headers=LazyHeaders(self._vault, user_id, pid, names) if names else {},
                    max_tokens_param="max_completion_tokens"
                    if e["protocol"] == "openai" and host == "api.openai.com"
                    else "max_tokens",
                    prices=_price_map(models),
                )
            )
        return out

    # ---------- writes ----------
    def upsert_provider(self, user_id: str, body: ProviderWrite, *, create: bool | None = None) -> Settings:
        """create=True: 409 if the id exists; False: 404 if it does not; None: upsert."""
        base_url = validate_base_url(body.base_url)
        header_names: list[str] | None = None
        if body.headers is not None:
            header_names = list(body.headers)
            lowered = [h.lower() for h in header_names]
            if len(set(lowered)) != len(lowered):
                raise SettingsError(422, "headers: duplicate header names")
            bad = sorted(h for h in lowered if h in FORBIDDEN_HEADERS)
            if bad:
                raise SettingsError(422, f"headers: not allowed: {', '.join(bad)}")
            for hname, hval in (body.headers or {}).items():
                v = hval.get_secret_value()
                if not v or not set(v) <= _PRINTABLE:
                    raise SettingsError(422, f"headers.{hname}: must be non-empty printable ASCII")
        with self._lock:
            saved = self._saved_providers(user_id)
            existing = next((e for e in saved if e["id"] == body.id), None)
            if existing is not None and create is True:
                raise SettingsError(409, f"provider {body.id} already exists")
            if existing is None and create is False:
                raise SettingsError(404, f"provider {body.id} not found")
            if existing is None and len(saved) >= MAX_PROVIDERS:
                raise SettingsError(422, f"at most {MAX_PROVIDERS} providers")
            entry: dict[str, Any] = dict(existing or {"models": [], "toolMode": "auto"})
            entry.update(id=body.id, name=body.name, protocol=body.protocol, baseUrl=base_url)
            if body.models is not None:
                entry["models"] = [m.dump() for m in body.models]
            if body.tool_mode is not None:
                entry["toolMode"] = body.tool_mode
            if existing is not None and existing.get("baseUrl") != base_url:
                entry.pop("status", None)  # a previous test result no longer applies
            key = body.reveal_key()
            if key is not None:
                self._vault.put(user_id, provider_key_name(body.id), key)
            if header_names is not None:
                old = list(entry.get("headers") or [])
                for name in old:
                    if name.lower() not in {h.lower() for h in header_names}:
                        self._vault.delete(user_id, provider_header_name(body.id, name))
                for name, value in (body.headers or {}).items():
                    self._vault.put(user_id, provider_header_name(body.id, name), value.get_secret_value())
                entry["headers"] = header_names
            saved = [entry if e["id"] == body.id else e for e in saved]
            if existing is None:
                saved.append(entry)
            self._save(user_id, "providers", saved)
        self._notify(user_id)
        return self.load(user_id)

    def delete_provider(self, user_id: str, provider_id: str) -> Settings:
        with self._lock:
            saved = self._saved_providers(user_id)
            existing = next((e for e in saved if e["id"] == provider_id), None)
            if existing is None:
                raise SettingsError(404, f"provider {provider_id} not found")
            self._vault.delete(user_id, provider_key_name(provider_id))
            self._vault.delete_prefix(user_id, provider_key_name(provider_id) + ":")  # header secrets
            rest = [e for e in saved if e["id"] != provider_id]
            tiers = self._pruned_tiers(user_id, provider_id)
            with self._db.transaction() as tx:  # providers and tiers change together or not at all
                if rest:
                    tx("INSERT INTO settings (user_id, section, json, updated_at) VALUES (?,?,?,?) "
                       "ON CONFLICT(user_id, section) DO UPDATE SET json=excluded.json, "
                       "updated_at=excluded.updated_at",
                       (user_id, "providers", json.dumps(rest, separators=(",", ":")), utcnow()))
                else:
                    tx("DELETE FROM settings WHERE user_id=? AND section=?", (user_id, "providers"))
                if tiers == "keep":
                    pass
                elif tiers is None:
                    tx("DELETE FROM settings WHERE user_id=? AND section=?", (user_id, "tiers"))
                else:
                    tx("INSERT INTO settings (user_id, section, json, updated_at) VALUES (?,?,?,?) "
                       "ON CONFLICT(user_id, section) DO UPDATE SET json=excluded.json, "
                       "updated_at=excluded.updated_at",
                       (user_id, "tiers", json.dumps(tiers.dump(), separators=(",", ":")), utcnow()))
        self._notify(user_id)
        return self.load(user_id)

    def _pruned_tiers(self, user_id: str, provider_id: str) -> TierMap | str | None:
        """Tier map after dropping references to a deleted provider: a lost primary is replaced by its first
        fallback. "keep" = nothing saved; None = a tier is left with no route, so discard the saved map."""
        tiers = self._load_tiers(user_id)
        if tiers is None:
            return "keep"
        routes: dict[str, TierRoute] = {}
        for tier in TIERS:
            r = getattr(tiers, tier)
            chain = [TierRef(provider_id=r.provider_id, model=r.model), *r.fallbacks]
            chain = [c for c in chain if c.provider_id != provider_id]
            if not chain:
                return None
            head, rest = chain[0], chain[1:]
            routes[tier] = TierRoute(provider_id=head.provider_id, model=head.model, fallbacks=rest)
        return TierMap(**routes)

    def set_tiers(self, user_id: str, tiers: TierMap) -> Settings:
        with self._lock:
            known = {c.id for c in self.provider_configs(user_id)}
            msgs = []
            for tier in TIERS:
                r = getattr(tiers, tier)
                for pid in [r.provider_id, *(f.provider_id for f in r.fallbacks)]:
                    if pid not in known:
                        msgs.append(f"tiers.{tier}: unknown provider {pid!r}")
            if msgs:
                raise SettingsError(422, *dict.fromkeys(msgs))
            self._save(user_id, "tiers", tiers.dump())
        self._notify(user_id)
        return self.load(user_id)

    def set_limits(self, user_id: str, limits: Limits) -> Settings:
        with self._lock:
            self._save(user_id, "limits", limits.dump())
        self._notify(user_id)
        return self.load(user_id)

    def set_search(self, user_id: str, body: SearchWrite) -> Settings:
        with self._lock:
            key = body.reveal_key()
            if (
                body.backend in ("brave", "tavily")
                and key is None
                and not self._vault.has(user_id, SEARCH_KEY_NAME)
            ):
                raise SettingsError(422, f"apiKey: required for backend {body.backend}")
            if key is not None:
                self._vault.put(user_id, SEARCH_KEY_NAME, key)
            self._save(user_id, "search", {"backend": body.backend})
        self._notify(user_id)
        return self.load(user_id)

    # ---------- test connection ----------
    async def test_provider(self, user_id: str, provider_id: str) -> ProviderTestResult:
        saved = self._saved_providers(user_id)
        entry = next((e for e in saved if e["id"] == provider_id), None)
        configs = self._saved_configs(user_id, saved) if saved else self._env_configs()
        cfg = next((c for c in configs if c.id == provider_id), None)
        if cfg is None:
            raise SettingsError(404, f"provider {provider_id} not found")
        preferred: list[str] = []
        tiers = self._load_tiers(user_id)
        if tiers is not None:
            for r in (tiers.standard, tiers.fast, tiers.deep):
                if r.provider_id == provider_id:
                    preferred.append(r.model)
        preferred += [m for t in ("standard", "fast", "deep") if (m := cfg.model_for(t))]  # type: ignore[arg-type]
        client = self._http
        if client is None:
            client = shared_client()
        result = await asyncio.wait_for(probe(cfg, preferred=preferred, client=client), timeout=40)
        if entry is not None:
            await asyncio.to_thread(self._save_probe, user_id, provider_id, result)
            self._notify(user_id)
        return result

    def _save_probe(self, user_id: str, provider_id: str, result: ProviderTestResult) -> None:
        with self._lock:
            saved = self._saved_providers(user_id)
            for e in saved:
                if e["id"] != provider_id:
                    continue
                if result.ok:
                    keep = {m["id"]: m for m in e.get("models", [])}
                    merged = []
                    for m in result.models:
                        old = keep.get(m.id) or {}
                        merged.append(
                            m.model_copy(
                                update={
                                    "label": old.get("label") or m.label,
                                    "price_in": old.get("priceIn"),
                                    "price_out": old.get("priceOut"),
                                }
                            ).dump()
                        )
                    e["models"] = merged[:500]
                    e["status"] = ProviderStatus(ok=True, checked_at=utcnow()).dump()
                else:
                    msg = result.error.message if result.error else "failed"
                    e["status"] = ProviderStatus(ok=False, checked_at=utcnow(), error=msg).dump()
                self._save(user_id, "providers", saved)
                return
