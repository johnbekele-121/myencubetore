"""SettingsService: saved settings (agents.db + vault) over env autodetect over routing.yaml defaults.

Implements `seams.SettingsStore`. Keys and secret header values only ever go to the vault; the read model
(`mye_kit.contracts.Settings`) carries last4 / hasKey and header names, never values.
Writes are synchronous and tiny (SQLite); `subscribe` callbacks run after each committed change.
"""

from __future__ import annotations

import asyncio
import contextlib
import ipaddress
import json
import logging
import socket
import threading
import time
from collections.abc import Awaitable, Callable, Mapping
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
from .probe import map_error, probe

log = logging.getLogger(__name__)

MAX_PROVIDERS = 10
LOCAL_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})
FORBIDDEN_HEADERS = frozenset({"host", "content-length", "transfer-encoding", "connection"})
_PRINTABLE = frozenset(chr(c) for c in range(0x20, 0x7F))
PLACEHOLDER = "none"  # TierRoute needs a provider id and model even when nothing is configured; reserved id
TEST_TOTAL_S = 18.0  # the whole test endpoint (probe + saving the result); the Node proxy allows 25 s
RETARGET_MSG = "re-enter the API key when changing the URL or protocol"
RETARGET_HEADERS_MSG = (
    "re-enter the header values (or send headers: {} to drop them) when changing the URL or protocol"
)
# Never reachable from a provider baseUrl: link-local and cloud metadata endpoints. Localhost and private LAN
# ranges stay allowed (local models, home proxies).
_BLOCKED_NETS = tuple(ipaddress.ip_network(n) for n in (
    "169.254.0.0/16", "fe80::/10", "100.100.100.200/32", "fd00:ec2::254/128"))
_BLOCKED_NAMES = frozenset({"metadata.google.internal", "metadata", "instance-data"})
_NON_CHAT = ("embed", "whisper", "tts", "dall-e", "moderation", "image")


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
    check_destination(url)
    return url.rstrip("/")


def _host_ip(host: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        try:  # legacy forms such as 2852039166 or 0xa9fea9fe that resolvers still accept
            ip = ipaddress.ip_address(socket.inet_aton(host))
        except (OSError, ValueError):
            return None
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        return ip.ipv4_mapped
    return ip


APP_PORTS = frozenset({4500, 4600})  # this app's own Node and Python listeners


def _is_loopbackish(host: str, ip: ipaddress.IPv4Address | ipaddress.IPv6Address | None) -> bool:
    return host == "localhost" or host.endswith(".localhost") or (
        ip is not None and (ip.is_loopback or ip.is_unspecified))


def check_destination(raw: str) -> None:
    """422 for link-local and cloud-metadata destinations (literal hosts) and for this app's own ports on
    loopback. Applied on save and before every probe, so env-provided URLs are covered too."""
    try:
        parts = urlsplit(raw.strip())
        host = (parts.hostname or "").lower().rstrip(".")
        port = parts.port
    except ValueError:
        raise SettingsError(422, "baseUrl: not a valid URL") from None
    ip = _host_ip(host)
    if host in _BLOCKED_NAMES or (ip is not None and any(ip in net for net in _BLOCKED_NETS)):
        raise SettingsError(422, "baseUrl: link-local and metadata addresses are not allowed")
    if port in APP_PORTS and _is_loopbackish(host, ip):
        raise SettingsError(422, "baseUrl: this app's own ports (4500, 4600) are not allowed")


Resolver = Callable[[str, int], Awaitable[list[str]]]


async def _getaddrinfo(host: str, port: int) -> list[str]:
    infos = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
    return list(dict.fromkeys(str(i[4][0]) for i in infos))


async def check_destination_resolved(raw: str, resolve: Resolver | None = None) -> None:
    """check_destination plus name resolution: a hostname that resolves to a link-local or metadata address,
    or to loopback on this app's own ports, is refused. Loopback and private LAN stay allowed (local models).
    Unresolvable names pass here; the request itself fails later. (A resolver answering differently at
    connect time is not covered: no pinning.)"""
    check_destination(raw)
    parts = urlsplit(raw.strip())
    host = (parts.hostname or "").lower().rstrip(".")
    if not host or _host_ip(host) is not None or host == "localhost":
        return
    port = parts.port or (443 if parts.scheme == "https" else 80)
    try:
        addrs = await (resolve or _getaddrinfo)(host, port)
    except (OSError, UnicodeError):
        return
    for a in addrs:
        ip = _host_ip(a.split("%", 1)[0])
        if ip is None:
            continue
        if any(ip in net for net in _BLOCKED_NETS):
            raise SettingsError(422, "baseUrl: host resolves to a link-local or metadata address")
        if port in APP_PORTS and (ip.is_loopback or ip.is_unspecified):
            raise SettingsError(422, "baseUrl: this app's own ports (4500, 4600) are not allowed")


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
        resolver: Resolver | None = None,
    ) -> None:
        self._db = db
        self._vault = vault
        self._env = env
        self.routing = routing
        self._http = http_client
        self._resolver = resolver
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
        saved, env_only = self._view(user_id)
        providers = [self._read_provider(user_id, e) for e in saved] + [
            self._read_env_provider(c) for c in env_only
        ]
        configs = self._saved_configs(user_id, saved) + env_only
        tiers_saved = self._load_tiers(user_id)
        limits_saved = self._load_limits(user_id)
        search_saved = self._load_search(user_id)
        env_limits = self._env_limits()
        limits = limits_saved or env_limits or self._default_limits()
        search = self._read_search(user_id, search_saved)
        return Settings(
            providers=providers,
            tiers=tiers_saved or self._default_tiers(configs),
            limits=limits,
            search=search,
            source=SettingsSource(
                providers="saved" if saved else ("env" if env_only else "default"),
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

    def _view(self, user_id: str) -> tuple[list[dict[str, Any]], list[ProviderConfig]]:
        """(saved provider entries, env providers not shadowed by a saved one). Saved wins on an id clash."""
        saved = self._saved_providers(user_id)
        ids = {e["id"] for e in saved}
        return saved, [c for c in self._env_configs() if c.id not in ids]

    def provider_configs(self, user_id: str) -> list[ProviderConfig]:
        saved, env_only = self._view(user_id)
        return self._saved_configs(user_id, saved) + env_only

    def router_config(self, user_id: str) -> tuple[list[ProviderConfig], TierMap | None, Limits | None]:
        """(providers, saved tier map or None, saved limits or None) for `Router.reconfigure`."""
        return self.provider_configs(user_id), self._load_tiers(user_id), self._load_limits(user_id)

    def configured_max_concurrency(self, user_id: str) -> int | None:
        """Pipeline concurrency: saved limits > MYE_MAX_CONCURRENCY > None (the pipeline default)."""
        saved = self._load_limits(user_id)
        if saved is not None:
            return saved.max_concurrency
        env = self._env_limits()
        if env is not None and "MYE_MAX_CONCURRENCY" in self._env:
            return env.max_concurrency
        return None

    # ---------- storage ----------
    def _section(self, user_id: str, section: str) -> Any:
        rows = self._db.execute("SELECT json FROM settings WHERE user_id=? AND section=?", (user_id, section))
        if not rows:
            return None
        try:
            return json.loads(str(rows[0][0]))
        except ValueError:
            log.warning("ignoring unreadable saved %s settings; using defaults", section)
            return None

    def _save(self, user_id: str, section: str, value: Any) -> None:
        self._db.execute(
            "INSERT INTO settings (user_id, section, json, updated_at) VALUES (?,?,?,?) "
            "ON CONFLICT(user_id, section) DO UPDATE SET json=excluded.json, updated_at=excluded.updated_at",
            (user_id, section, json.dumps(value, separators=(",", ":")), utcnow()),
        )

    def _saved_providers(self, user_id: str) -> list[dict[str, Any]]:
        raw = self._section(user_id, "providers")
        if not raw:
            return []
        try:
            if not isinstance(raw, list):
                raise TypeError("not a list")
            for e in raw:
                if not (isinstance(e, dict) and e["id"] and e["name"] and e["protocol"] and e["baseUrl"]):
                    raise ValueError("incomplete entry")
                [ModelInfo.model_validate(m) for m in e.get("models", [])]
                if e.get("status"):
                    ProviderStatus.model_validate(e["status"])
        except (ValidationError, KeyError, TypeError, ValueError):
            log.warning("ignoring invalid saved providers settings; using defaults")
            return []
        return list(raw)

    def _load_tiers(self, user_id: str) -> TierMap | None:
        raw = self._section(user_id, "tiers")
        if not raw:
            return None
        try:
            return TierMap.model_validate(raw)
        except ValidationError:
            log.warning("ignoring invalid saved tiers settings; using defaults")
            return None

    def _load_limits(self, user_id: str) -> Limits | None:
        raw = self._section(user_id, "limits")
        if not raw:
            return None
        try:
            return Limits.model_validate(raw)
        except ValidationError:
            log.warning("ignoring invalid saved limits settings; using defaults")
            return None

    def _load_search(self, user_id: str) -> dict[str, Any] | None:
        raw = self._section(user_id, "search")
        if not raw:
            return None
        if isinstance(raw, dict) and raw.get("backend") in ("native", "brave", "tavily", "off"):
            return raw
        log.warning("ignoring invalid saved search settings; using defaults")
        return None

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
            origin="env",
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
            origin="saved",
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
        protocol match one, else the best known model (tested chat model with tools, then any chat model)
        for every tier."""
        d = (self.routing.get("defaults") or {}).get(e["id"])
        if d and d.get("protocol") == e["protocol"]:
            return {t: str((d.get("models") or {}).get(t, "")) for t in TIERS}
        models = [m for m in e.get("models") or [] if m.get("id")]
        chat = [m for m in models if not _non_chat(m["id"])] or models
        best = next((m for m in chat if m.get("streaming") and m.get("tools") in ("native", "json")), None)
        first = (best or (chat[0] if chat else {})).get("id", "")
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
        """create=True: 409 if a saved provider with the id exists; False: 404 if neither a saved nor an env
        provider has the id; None: upsert. Saving over an env id creates a saved override that does not
        inherit the env key. Changing the URL or protocol requires the key (and secret headers) again."""
        if body.id == PLACEHOLDER:
            raise SettingsError(422, f"id: {PLACEHOLDER!r} is reserved")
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
        key = body.reveal_key()
        with self._lock:
            saved = self._saved_providers(user_id)
            existing = next((e for e in saved if e["id"] == body.id), None)
            if existing is not None and create is True:
                raise SettingsError(409, f"provider {body.id} already exists")
            if existing is None and create is False and body.id not in {c.id for c in self._env_configs()}:
                raise SettingsError(404, f"provider {body.id} not found")
            if existing is None and len(saved) >= MAX_PROVIDERS:
                raise SettingsError(422, f"at most {MAX_PROVIDERS} providers")
            retargeted = existing is not None and (
                existing.get("baseUrl") != base_url or existing.get("protocol") != body.protocol
            )
            if retargeted:  # stored credentials must never reach a different endpoint
                if key is None and self._vault.has(user_id, provider_key_name(body.id)):
                    raise SettingsError(422, RETARGET_MSG)
                if body.headers is None and (existing or {}).get("headers"):
                    raise SettingsError(422, RETARGET_HEADERS_MSG)
            entry: dict[str, Any] = dict(existing or {"models": [], "toolMode": "auto"})
            entry.update(id=body.id, name=body.name, protocol=body.protocol, baseUrl=base_url)
            if body.models is not None:
                entry["models"] = [m.dump() for m in body.models]
            if body.tool_mode is not None:
                entry["toolMode"] = body.tool_mode
            if retargeted:
                entry.pop("status", None)  # a previous test result no longer applies
            saved = [entry if e["id"] == body.id else e for e in saved]
            if existing is None:
                saved.append(entry)
            kname = provider_key_name(body.id)
            with self._db.transaction():  # row + vault together (the vault shares this connection)
                if existing is None:  # never inherit secrets left behind by an earlier provider with this id
                    self._vault.delete(user_id, kname)
                    self._vault.delete_prefix(user_id, kname + ":")
                if key is not None:
                    self._vault.put(user_id, kname, key)
                if header_names is not None:
                    keep = {h.lower() for h in header_names}
                    for name in list((existing or {}).get("headers") or []):
                        if name.lower() not in keep:
                            self._vault.delete(user_id, provider_header_name(body.id, name))
                    for name, value in (body.headers or {}).items():
                        hkey = provider_header_name(body.id, name)
                        self._vault.put(user_id, hkey, value.get_secret_value())
                    entry["headers"] = header_names
                self._save(user_id, "providers", saved)
        self._notify(user_id)
        return self.load(user_id)

    def delete_provider(self, user_id: str, provider_id: str) -> Settings:
        with self._lock:
            saved, env_only = self._view(user_id)
            existing = next((e for e in saved if e["id"] == provider_id), None)
            if existing is None:
                if any(c.id == provider_id for c in env_only):
                    raise SettingsError(409, "provider comes from the environment")
                raise SettingsError(404, f"provider {provider_id} not found")
            rest = [e for e in saved if e["id"] != provider_id]
            survives = provider_id in {c.id for c in self._env_configs()}  # the env provider shows again
            tiers = self._load_tiers(user_id)
            if tiers is not None and not survives:
                used = [t for t in TIERS if provider_id in _chain_ids(getattr(tiers, t))]
                if used:
                    raise SettingsError(
                        409, f"provider {provider_id} is used by tiers: {', '.join(used)}",
                        "change those tiers first")
            with self._db.transaction():
                if rest:
                    self._save(user_id, "providers", rest)
                else:
                    self._db.execute(
                        "DELETE FROM settings WHERE user_id=? AND section=?", (user_id, "providers"))
            try:  # after the commit: an orphaned secret is harmless, a deleted key on a live provider is not
                self._vault.delete(user_id, provider_key_name(provider_id))
                self._vault.delete_prefix(user_id, provider_key_name(provider_id) + ":")  # header secrets
            except Exception:
                log.warning("could not clean up vault entries of provider %s", provider_id)
        self._notify(user_id)
        return self.load(user_id)

    def set_tiers(self, user_id: str, tiers: TierMap) -> Settings:
        with self._lock:
            known = {c.id for c in self.provider_configs(user_id)}
            msgs = []
            for tier in TIERS:
                for pid in _chain_ids(getattr(tiers, tier)):
                    if pid == PLACEHOLDER:
                        msgs.append(f"tiers.{tier}: no provider is configured")
                    elif pid not in known:
                        msgs.append(f"tiers.{tier}: unknown provider {pid!r}")
            if msgs:
                raise SettingsError(422, *dict.fromkeys(msgs))
            self._save(user_id, "tiers", tiers.dump())
        self._notify(user_id)
        return self.load(user_id)

    def set_limits(self, user_id: str, limits: Limits) -> Settings:
        """Replaces the whole limits object: fields the caller left out take their defaults."""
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
        cfg = next((c for c in self.provider_configs(user_id) if c.id == provider_id), None)
        if cfg is None:
            raise SettingsError(404, f"provider {provider_id} not found")
        await check_destination_resolved(cfg.base_url, self._resolver)
        preferred: list[str] = []
        tiers = self._load_tiers(user_id)
        if tiers is not None:
            for r in (tiers.standard, tiers.fast, tiers.deep):
                if r.provider_id == provider_id:
                    preferred.append(r.model)
        preferred += [m for t in ("standard", "fast", "deep") if (m := cfg.model_for(t))]  # type: ignore[arg-type]
        preferred += [m["id"] for m in (entry or {}).get("models", []) if m.get("id")]
        preferred = list(dict.fromkeys(preferred))
        client = self._http
        if client is None:
            client = shared_client()
        t0 = time.monotonic()
        try:
            async with asyncio.timeout(TEST_TOTAL_S):
                result = await probe(cfg, preferred=preferred, client=client)
                if entry is not None:
                    await asyncio.to_thread(self._save_probe, user_id, provider_id, result)
        except TimeoutError as e:
            result = ProviderTestResult(
                ok=False, models=[], latency_ms=int((time.monotonic() - t0) * 1000), error=map_error(e))
        if entry is not None:
            self._notify(user_id)
        return result

    def _save_probe(self, user_id: str, provider_id: str, result: ProviderTestResult) -> None:
        with self._lock:
            saved = self._saved_providers(user_id)
            for e in saved:
                if e["id"] != provider_id:
                    continue
                if result.ok:
                    old_models = {m["id"]: m for m in e.get("models", [])}
                    merged = []
                    for m in result.models:
                        old = old_models.get(m.id) or {}
                        merged.append(
                            m.model_copy(
                                update={
                                    "label": old.get("label") or m.label,
                                    "price_in": old.get("priceIn"),
                                    "price_out": old.get("priceOut"),
                                }
                            ).dump()
                        )
                    seen = {m["id"] for m in merged}
                    merged += [m for i, m in old_models.items() if i not in seen]  # user-entered models stay
                    e["models"] = merged[:500]
                    e["status"] = ProviderStatus(ok=True, checked_at=utcnow()).dump()
                else:
                    msg = result.error.message if result.error else "failed"
                    e["status"] = ProviderStatus(ok=False, checked_at=utcnow(), error=msg).dump()
                self._save(user_id, "providers", saved)
                return


def _chain_ids(route: TierRoute) -> list[str]:
    return [route.provider_id, *(f.provider_id for f in route.fallbacks)]


def _non_chat(model_id: str) -> bool:
    low = model_id.lower()
    return any(w in low for w in _NON_CHAT)
