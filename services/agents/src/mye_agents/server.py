"""Local Python HTTP server: starts due-diligence runs, serves status, hosts the profile sub-app.

Both local processes authenticate each other with MYE_INTERNAL_TOKEN (`authorization: Bearer ...`).
Node proxies browser calls and adds it. `GET /health` is the only unauthenticated route.
Host must be loopback:<port> (421 otherwise).
Runs execute as asyncio tasks; patches go to Node through HttpApiSink, events through the shared publisher.
No arithmetic here beyond counters; keys are never logged or returned.
"""

from __future__ import annotations

import asyncio
import contextlib
import hmac
import json
import logging
import os
import uuid
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Mapping
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime
from functools import cache
from typing import Any
from urllib.parse import urlparse

from mye_kit.contracts import (
    Limits,
    ProviderWrite,
    RejectedPatch,
    RescoreAccepted,
    RescoreRequest,
    RunError,
    RunStartRequest,
    RunStartResponse,
    RunStatus,
    SearchWrite,
    TierMap,
)
from mye_kit.redact import redact, register_secret
from pydantic import ValidationError
from starlette.applications import Starlette
from starlette.middleware import Middleware
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Mount, Route
from starlette.types import ASGIApp, Receive, Scope, Send

from .fakes import FakeGraph, OfflineFetcher, OfflineSearch, fake_engine, offline_graph
from .llm.http import aclose_shared
from .orchestrator import Pipeline, RunRequest, ToolDeps
from .settings import SettingsError, SettingsService
from .settings.service import check_destination_resolved

log = logging.getLogger(__name__)
_log = log
VERSION = "0.1.0"
MIN_TOKEN_LENGTH = 32
MAX_TRACKED_RUNS = 256
MAX_BODY_BYTES = 64 * 1024


@dataclass(frozen=True)
class ServerSettings:
    internal_token: str = field(repr=False)
    api_url: str = "http://127.0.0.1:4500"
    max_runs: int = 2
    fake_llm: bool = False
    fake_search: bool = False  # MYE_FAKE_SEARCH=1: offline search/fetch fakes whatever the provider (tests)
    user_id: str = "local"
    port: int = 4600

    def __post_init__(self) -> None:
        if len(self.internal_token) < MIN_TOKEN_LENGTH:
            raise ValueError(
                f"MYE_INTERNAL_TOKEN is required and must be at least {MIN_TOKEN_LENGTH} characters"
            )
        if self.max_runs < 1:
            raise ValueError("MYE_MAX_RUNS must be >= 1")
        register_secret(self.internal_token)

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> ServerSettings:
        env = os.environ if env is None else env
        try:
            max_runs = int(env.get("MYE_MAX_RUNS", "2"))
        except ValueError:
            raise ValueError("MYE_MAX_RUNS must be an integer") from None
        try:
            port = int(env.get("MYE_AGENTS_PORT", "4600"))
        except ValueError:
            raise ValueError("MYE_AGENTS_PORT must be an integer") from None
        return cls(
            internal_token=env.get("MYE_INTERNAL_TOKEN", ""),
            api_url=env.get("MYE_API_URL") or "http://127.0.0.1:4500",
            max_runs=max_runs,
            fake_llm=env.get("MYE_FAKE_LLM") == "1",
            fake_search=env.get("MYE_FAKE_SEARCH") == "1",
            user_id=env.get("MYE_USER_ID") or "local",
            port=port,
        )


@dataclass
class RunRecord:
    run_id: str
    idea_id: str
    started_at: str
    state: str = "queued"
    ended_at: str | None = None
    version: int | None = None
    failed: list[str] | None = None
    rejected: list[RejectedPatch] | None = None
    tokens_in: int | None = None
    tokens_out: int | None = None
    cost_usd: float | None = None
    cost_known: bool | None = None
    error: RunError | None = None
    task: asyncio.Task[None] | None = field(default=None, repr=False)

    def status(self) -> RunStatus:
        return RunStatus(
            run_id=self.run_id,
            idea_id=self.idea_id,
            state=self.state,  # type: ignore[arg-type]
            started_at=self.started_at,
            ended_at=self.ended_at,
            version=self.version,
            failed=self.failed,
            rejected=self.rejected,
            tokens_in=self.tokens_in,
            tokens_out=self.tokens_out,
            cost_usd=self.cost_usd,
            cost_known=self.cost_known,
            error=self.error,
        )

    @property
    def active(self) -> bool:
        return self.state in ("queued", "running")


_CATALOG_KEYS = ("id", "name", "initials", "color", "wave", "tier", "owns", "reads", "mandate")


@cache
def _persona_catalog() -> tuple[dict[str, Any], ...]:
    """Public persona metadata from the spec frontmatter, in wave order then id. Built once; never includes
    the prompt body, tools or evals."""
    from .personas import load_all

    specs = sorted((p.spec for p in load_all().values()), key=lambda s: (s.wave, s.id))
    return tuple({k: getattr(s, k) for k in _CATALOG_KEYS} for s in specs)


def _now() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _json(status: int, body: Any) -> JSONResponse:
    return JSONResponse(body, status_code=status)


class HostCheck:
    """Pure ASGI middleware (defence in depth against DNS rebinding): Host must be loopback + our port."""

    def __init__(self, app: ASGIApp, port: int) -> None:
        self.app = app
        self._allowed = {f"127.0.0.1:{port}".encode(), f"localhost:{port}".encode()}

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http":
            host = b""
            for k, v in scope["headers"]:
                if k == b"host":
                    host = v.strip().lower()
                    break
            if host not in self._allowed:
                await _json(421, {"error": "misdirected request"})(scope, receive, send)
                return
        await self.app(scope, receive, send)


class _TerminalTracker:
    """Publisher wrapper recording which runs already emitted run.done / run.error."""

    def __init__(self, inner: Any) -> None:
        self._inner = inner
        self.terminal: set[str] = set()

    def publish(self, run_id: str, type: str, **payload: Any) -> Any:
        if type in ("run.done", "run.error"):
            self.terminal.add(run_id)
        return self._inner.publish(run_id, type, **payload)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)


class InternalAuth:
    """Pure ASGI middleware: bearer token on everything except GET /health."""

    def __init__(self, app: ASGIApp, token: str) -> None:
        self.app = app
        self._token = token.encode()

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or (scope["method"] == "GET" and scope["path"] == "/health"):
            await self.app(scope, receive, send)
            return
        supplied = b""
        for k, v in scope["headers"]:
            if k == b"authorization":
                prefix = b"bearer "
                if v[: len(prefix)].lower() == prefix:
                    supplied = v[len(prefix) :].strip()
                break
        if not hmac.compare_digest(supplied, self._token):
            await _json(401, {"error": "unauthorized"})(scope, receive, send)
            return
        await self.app(scope, receive, send)


def _default_router_factory(settings: ServerSettings, state: _State) -> Any:
    """Router from saved settings > env > defaults; later changes arrive through `reconfigure`.
    With the settings store unavailable (vault cannot open) runs still work from the environment."""
    from .llm.config import from_env, load_routing
    from .pipeline import build_router
    from .router import Router

    if settings.fake_llm:
        return build_router(True)
    service = state.settings_service
    if service is None:  # vault unavailable: environment providers, in-memory daily budget
        routing = load_routing()
        return Router(from_env(os.environ, routing), routing=routing,
                      vet_destination=check_destination_resolved)
    from .budget import SqliteBudget

    router = Router([], routing=service.routing, budget=SqliteBudget(service.db),
                    vet_destination=check_destination_resolved)
    _reconfigure(router, service, settings.user_id)
    return router


def _reconfigure(router: Any, service: SettingsService, user_id: str) -> None:
    providers, tiers, limits = service.router_config(user_id)
    router.reconfigure(providers, tiers=tiers, limits=limits)


def _open_vault(db: Any) -> Any:
    """The one place the vault is constructed. Blocking (keychain / key file): call via asyncio.to_thread."""
    from .vault import Vault  # lazy: pulls in the crypto dependency only when settings are used

    return Vault(db).open()


def _default_settings_service() -> SettingsService:
    from .agents_db import AgentsDb
    from .llm.config import load_routing

    db = AgentsDb()
    return SettingsService(db, _open_vault(db), os.environ, load_routing())


def _safe_message(exc: BaseException) -> str:
    """A message that is safe to show: vault errors carry no key material by contract, others only a type."""
    if _is_vault_error(exc):
        return redact(str(exc))[:200] or "vault error"
    return type(exc).__name__


def _is_vault_error(exc: BaseException) -> bool:
    try:
        from .vault import VaultError
    except Exception:  # crypto dependency missing: its absence is the vault failure
        return isinstance(exc, ImportError)
    return isinstance(exc, VaultError)


def _default_sink_factory(settings: ServerSettings) -> Any:
    from .sinks import HttpApiSink

    return HttpApiSink(settings.api_url, token=settings.internal_token, user_id=settings.user_id)


def _default_publisher_factory(settings: ServerSettings) -> Any:
    from mye_kit.events import NodeEventPublisher

    return NodeEventPublisher(settings.api_url, settings.internal_token)


def _default_engine_factory(settings: ServerSettings) -> Any:
    from mye_kit.engine import EngineClient, LocalTransport, default_engine

    if settings.fake_llm:
        return EngineClient(LocalTransport(fake_engine()))
    return default_engine()


_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})


class FakeSearchRefused(RuntimeError):
    """MYE_FAKE_SEARCH is set but a run could call a model that is not loopback or the built-in fake."""


class _State:
    def __init__(
        self,
        settings: ServerSettings,
        router_factory: Callable[[], Any],
        sink_factory: Callable[[], Any],
        publisher: Any,
        engine_factory: Callable[[], Any],
        settings_service: SettingsService | None = None,
        reload_router: bool = True,
    ) -> None:
        self.settings = settings
        self.settings_service = settings_service
        self.reload_router = reload_router
        self._subscribed = False
        self.settings_error: str | None = None
        self._init_lock: asyncio.Lock | None = None
        self.router_factory = router_factory
        self.sink_factory = sink_factory
        self.publisher = _TerminalTracker(publisher)
        self.engine_factory = engine_factory
        self.router: Any = None
        self.engine: Any = None
        self.profile: Any = None
        self.runs: OrderedDict[str, RunRecord] = OrderedDict()
        self.search_factory: Any = None
        self.usage_store: Any = None
        self._offline_fetcher: Any = None

    async def ensure_settings(self) -> SettingsService | None:
        """Build the settings service once (blocking keychain/db work runs in a thread). Returns None and
        records `settings_error` when the vault cannot open; the next call retries."""
        if self.settings_service is None:
            if self._init_lock is None:
                self._init_lock = asyncio.Lock()
            async with self._init_lock:
                if self.settings_service is None:
                    try:
                        self.settings_service = await asyncio.to_thread(_default_settings_service)
                        self.settings_error = None
                    except Exception as e:
                        self.settings_error = _safe_message(e)
                        log.warning("settings unavailable: %s", self.settings_error)
                        return None
        if not self._subscribed:
            self._subscribed = True
            self.settings_service.subscribe(self._on_settings_changed)
        return self.settings_service

    def _on_settings_changed(self, user_id: str) -> None:
        if self.router is not None and self.reload_router and user_id == self.settings.user_id:
            _reconfigure(self.router, self.settings_service, user_id)  # type: ignore[arg-type]

    def run_limits(self) -> tuple[int, int | None]:
        """(max concurrent runs, pipeline concurrency or None for the default). Precedence for both:
        saved > env > default. With no settings service (fake/offline, or the vault failed to open) the
        ServerSettings value applies."""
        svc = self.settings_service
        if svc is None:
            return self.settings.max_runs, None
        try:
            s = svc.load(self.settings.user_id)
            conc = svc.configured_max_concurrency(self.settings.user_id)
        except Exception as e:
            log.warning("could not read saved limits: %s", _safe_message(e))
            return self.settings.max_runs, None
        max_runs = s.limits.max_runs if s.source.limits == "saved" else self.settings.max_runs
        return max_runs, conc

    def get_router(self) -> Any:
        if self.router is None:
            self.router = self.router_factory()
        return self.router

    def _require_fake_models_only(self, svc: Any) -> None:
        """MYE_FAKE_SEARCH serves made-up pages as evidence, so it is honoured only when every model a run can
        call is the built-in fake or a provider on a loopback host (the mock model). No override."""
        if self.settings.fake_llm and svc is None:
            return
        for cfg in self.get_router()._configs:
            host = (urlparse(cfg.base_url).hostname or "").lower()
            if host not in _LOOPBACK_HOSTS:
                raise FakeSearchRefused(
                    f"MYE_FAKE_SEARCH is set but provider {cfg.id!r} is not on a loopback host: "
                    "made-up pages would be cited as evidence. Unset MYE_FAKE_SEARCH to run with a real model"
                )

    def run_tools(self) -> tuple[Any, Any, str]:
        """(search, fetcher, backend) for the next run: real backends from settings, fakes offline."""
        svc = self.settings_service
        if self.settings.fake_search:
            self._require_fake_models_only(svc)
            return OfflineSearch(), OfflineFetcher(), "fake"
        if self.settings.fake_llm and svc is None:
            return OfflineSearch(), OfflineFetcher(), "fake"
        from .page_cache import PageCache

        if svc is None:  # the vault could not open: env-only providers, so no saved search keys either
            from .search.backends import OffSearch
            from .search.fetch import HttpFetcher

            if self._offline_fetcher is None:
                self._offline_fetcher = HttpFetcher(PageCache())
            return OffSearch(), self._offline_fetcher, "off"
        if self.search_factory is None:
            from .search.factory import DefaultSearchFactory, RouterBudget

            self.search_factory = DefaultSearchFactory(
                svc, svc.vault, PageCache(), budget=RouterBudget(self.get_router)
            )
        return self.search_factory.build(self.settings.user_id)

    def get_usage_store(self) -> Any:
        """Per-run usage persistence over the settings service's AgentsDb; None offline (fake, no service)."""
        if self.usage_store is None and self.settings_service is not None:
            from .budget import RunUsageStore

            db = getattr(self.settings_service, "db", None)
            if db is not None:
                self.usage_store = RunUsageStore(db)
        return self.usage_store

    def graph_reader(self) -> Any:
        """Builder graph for agent runs: the profile store, or the empty fake when running offline."""
        if self.profile is None or self.settings.fake_llm:
            return FakeGraph(graph=offline_graph())
        return self.profile.reader()

    def get_engine(self) -> Any:
        if self.engine is None:
            self.engine = self.engine_factory()
        return self.engine

    def active_count(self) -> int:
        return sum(1 for r in self.runs.values() if r.active)

    def track(self, rec: RunRecord) -> None:
        self.runs[rec.run_id] = rec
        while len(self.runs) > MAX_TRACKED_RUNS:
            victim = next((k for k, r in self.runs.items() if not r.active), None)
            if victim is None:
                break
            del self.runs[victim]


async def _read_body(request: Request) -> bytes | None:
    """Body capped at MAX_BODY_BYTES (None = too large)."""
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > MAX_BODY_BYTES:
        return None
    buf = bytearray()
    async for chunk in request.stream():
        buf += chunk
        if len(buf) > MAX_BODY_BYTES:
            return None
    return bytes(buf)


def _finish(rec: RunRecord, state: str, error: RunError | None = None) -> None:
    rec.state = state
    rec.error = error
    rec.ended_at = _now()


def _publish_error_once(state: _State, rec: RunRecord, code: str, message: str) -> None:
    """Publish run.error unless the pipeline already emitted a terminal event for this run."""
    if rec.run_id in state.publisher.terminal:
        return
    with contextlib.suppress(Exception):
        state.publisher.publish(rec.run_id, "run.error", code=code, message=message)


async def _execute(state: _State, rec: RunRecord, req: RunRequest, concurrency: int | None = None) -> None:
    rec.state = "running"
    try:
        extra = {} if concurrency is None else {"max_concurrency": concurrency}
        search, fetcher, _backend = state.run_tools()
        pipe = Pipeline(
            router=state.get_router(),
            publisher=state.publisher,
            sink=state.sink_factory(),
            tools=ToolDeps(engine=state.get_engine(), search=search, fetcher=fetcher,
                           graph=state.graph_reader()),
            usage_store=state.get_usage_store(),
            **extra,
        )
        result = await pipe.run(req)
    except asyncio.CancelledError:
        _finish(rec, "error", RunError(code="internal", message="cancelled"))
        _publish_error_once(state, rec, "internal", "cancelled")
        raise
    except ValueError as e:
        msg = redact(str(e))[:500]
        _finish(rec, "error", RunError(code="validation", message=msg))
        _publish_error_once(state, rec, "validation", msg)
        return
    except Exception as e:
        _finish(rec, "error", RunError(code="internal", message=redact(f"{type(e).__name__}: {e}")[:500]))
        _publish_error_once(state, rec, "internal", type(e).__name__)
        return
    rec.version = result.version if result.version >= 1 else None
    rec.failed = list(result.failed)
    rec.rejected = [
        RejectedPatch(persona=r["persona"], error=redact(str(r.get("error")))[:500]) for r in result.rejected
    ]
    rec.tokens_in, rec.tokens_out = result.usage.input_tokens, result.usage.output_tokens
    rec.cost_usd, rec.cost_known = result.cost_usd, result.cost_known
    if result.ok:
        _finish(rec, "done")
    else:
        code = (
            result.error_code
            if result.error_code in ("budget", "provider", "timeout", "validation")
            else "internal"
        )
        _finish(rec, "error", RunError(code=code, message=redact(result.error or "run failed")[:500]))  # type: ignore[arg-type]


async def _execute_rescore(state: _State, rec: RunRecord, req: Any) -> None:
    from .rescore import run_rescore

    rec.state = "running"
    try:
        result = await run_rescore(
            req, router=state.get_router(), publisher=state.publisher, sink=state.sink_factory(),
            tools=ToolDeps(engine=state.get_engine(), search=None, fetcher=None, graph=state.graph_reader()),
            user_id=state.settings.user_id, usage_store=state.get_usage_store())
    except asyncio.CancelledError:
        _finish(rec, "error", RunError(code="internal", message="cancelled"))
        _publish_error_once(state, rec, "internal", "cancelled")
        raise
    except Exception as e:  # setup failures before the run could publish anything
        _finish(rec, "error", RunError(code="internal", message=type(e).__name__))
        _publish_error_once(state, rec, "internal", type(e).__name__)
        return
    rec.version = result.version
    rec.tokens_in, rec.tokens_out = result.usage.input_tokens, result.usage.output_tokens
    rec.cost_usd, rec.cost_known = result.cost_usd, result.cost_known
    if result.ok:
        _finish(rec, "done")
    else:
        known = ("budget", "provider", "timeout", "validation")
        code = result.error_code if result.error_code in known else "internal"
        message = redact(result.error or "run failed")[:500]
        _finish(rec, "error", RunError(code=code, message=message))  # type: ignore[arg-type]


def _settle_cancelled(state: _State, rec: RunRecord) -> None:
    """A task cancelled before it started never runs _execute: close the record and tell subscribers."""
    if rec.active:
        _finish(rec, "error", RunError(code="internal", message="cancelled"))
        _publish_error_once(state, rec, "internal", "cancelled")


def create_app(
    *,
    settings: ServerSettings,
    provider_factory: Callable[[], Any] | None = None,
    publisher: Any | None = None,
    sink_factory: Callable[[], Any] | None = None,
    engine_factory: Callable[[], Any] | None = None,
    settings_service: SettingsService | None = None,
) -> Starlette:
    """provider_factory returns a Router (lazy, once); sink_factory returns a PatchSink per run.
    settings_service is built lazily (agents.db + vault) when not injected."""
    state: _State
    state = _State(
        settings,
        provider_factory or (lambda: _default_router_factory(settings, state)),
        sink_factory or (lambda: _default_sink_factory(settings)),
        publisher if publisher is not None else _default_publisher_factory(settings),
        engine_factory or (lambda: _default_engine_factory(settings)),
        settings_service=settings_service,
        reload_router=settings_service is not None or (provider_factory is None and not settings.fake_llm),
    )

    async def health(request: Request) -> Response:
        return _json(200, {"ok": True, "version": VERSION})

    async def start_run(request: Request) -> Response:
        raw = await _read_body(request)
        if raw is None:
            return _json(413, {"error": "body too large"})
        try:
            body = RunStartRequest.model_validate_json(raw)
        except ValidationError as e:
            msgs = [
                f"{'.'.join(str(p) for p in err['loc'])}: {err['msg']}"
                for err in e.errors(include_input=False)
            ]
            return _json(422, {"error": "invalid request", "messages": msgs})
        if len(body.raw.strip()) < 10:
            return _json(
                422,
                {
                    "error": "invalid request",
                    "messages": ["raw: need at least 10 non-whitespace-padded characters"],
                },
            )
        if body.personas is not None:
            from .personas import load_all

            unknown = sorted(set(body.personas) - set(load_all()))
            if unknown:
                return _json(
                    422,
                    {
                        "error": "invalid request",
                        "messages": [f"personas: unknown persona(s) {', '.join(unknown)}"],
                    },
                )
        if state.settings_service is not None or not settings.fake_llm:
            await state.ensure_settings()
        try:
            state.run_tools()
        except FakeSearchRefused as e:
            return _json(409, {"error": str(e)})
        except Exception as e:  # other tool problems surface in the run itself
            log.warning("could not prepare run tools: %s", _safe_message(e))
        max_runs, concurrency = state.run_limits()
        if state.active_count() >= max_runs:
            return _json(429, {"error": "busy"})
        run_id = f"run-{uuid.uuid4().hex[:12]}"
        rec = RunRecord(run_id=run_id, idea_id=body.idea_id, started_at=_now())
        req = RunRequest(
            run_id=run_id,
            idea_id=body.idea_id,
            user_id=settings.user_id,
            raw_idea=body.raw,
            scenario=body.scenario.dump(),
            personas=body.personas,
            brief=body.brief.dump() if body.brief is not None else None,
        )
        state.track(rec)
        rec.task = asyncio.create_task(_execute(state, rec, req, concurrency), name=run_id)
        return _json(202, RunStartResponse(run_id=run_id, idea_id=body.idea_id).dump())

    async def get_run(request: Request) -> Response:
        run_id = request.path_params["run_id"]
        rec = state.runs.get(run_id)
        if rec is None:
            return _json(404, {"error": "not found"})
        status = rec.status()
        store = state.get_usage_store() if not rec.active else None
        if store is not None and status.tokens_in is None:
            stored = store.usage_for_run(run_id)
            if stored is not None:
                status = status.model_copy(
                    update={
                        "tokens_in": stored.tokens_in,
                        "tokens_out": stored.tokens_out,
                        "cost_usd": stored.cost_usd,
                        "cost_known": stored.cost_known,
                    }
                )
        return _json(200, status.dump())

    async def cancel_run(request: Request) -> Response:
        rec = state.runs.get(request.path_params["run_id"])
        if rec is None:
            return _json(404, {"error": "not found"})
        if rec.active and rec.task is not None:
            rec.task.cancel()
            await asyncio.gather(rec.task, return_exceptions=True)
            _settle_cancelled(state, rec)
        return _json(200, rec.status().dump())

    async def list_personas(request: Request) -> Response:
        try:
            catalog = _persona_catalog()
        except Exception as e:  # broken spec files: report the type only, never the file contents
            log.warning("persona catalog unavailable: %s", type(e).__name__)
            return _json(500, {"error": "persona catalog unavailable"})
        return _json(200, list(catalog))

    async def evaluate_answer_route(request: Request) -> Response:
        from .answers import AnswerError, EvaluateAnswerRequest, evaluate_answer
        from .router import BudgetExceeded, NoProviderAvailable

        raw = await _read_body(request)
        if raw is None:
            return _json(413, {"error": "body too large"})
        try:
            body = EvaluateAnswerRequest.model_validate_json(raw)
        except ValidationError as e:
            if any(err["type"] == "json_invalid" for err in e.errors(include_input=False)):
                return _json(400, {"error": "invalid json"})
            return _validation_error(e)
        if state.settings_service is not None or not settings.fake_llm:
            await state.ensure_settings()
        try:
            out = await evaluate_answer(state.get_router(), body, user_id=settings.user_id)
        except AnswerError as e:
            return _json(e.status, {"error": str(e)})
        except BudgetExceeded:
            return _json(429, {"error": "daily token budget reached"})
        except NoProviderAvailable:
            return _json(503, {"error": "no model provider available"})
        except Exception as e:  # provider failures: type only, never provider text
            log.warning("answer evaluation failed: %s", type(e).__name__)
            return _json(502, {"error": "evaluation failed"})
        return _json(200, out)

    async def rescore_route(request: Request) -> Response:
        from .rescore import RescoreError, validate_request

        raw = await _read_body(request)
        if raw is None:
            return _json(413, {"error": "body too large"})
        try:
            body = RescoreRequest.model_validate_json(raw)
        except ValidationError as e:
            if any(err["type"] == "json_invalid" for err in e.errors(include_input=False)):
                return _json(400, {"error": "invalid json"})
            return _validation_error(e)
        try:
            validate_request(body)
        except RescoreError as e:
            return _json(422, {"error": "invalid request", "messages": [str(e)]})
        if state.settings_service is not None or not settings.fake_llm:
            await state.ensure_settings()
        max_runs, _concurrency = state.run_limits()
        if state.active_count() >= max_runs:
            return _json(429, {"error": "busy"})
        if body.run_id in state.runs:
            return _json(409, {"error": "run id already used"})
        rec = RunRecord(run_id=body.run_id, idea_id=body.idea_id, started_at=_now())
        state.track(rec)
        rec.task = asyncio.create_task(_execute_rescore(state, rec, body), name=body.run_id)
        return _json(202, RescoreAccepted(run_id=body.run_id).dump())

    async def stage_prototype_route(request: Request) -> Response:
        from .stages import handle_stage_request

        return await handle_stage_request("prototype", request, state, settings.user_id, settings.fake_llm)

    async def stage_plan_route(request: Request) -> Response:
        from .stages import handle_stage_request

        return await handle_stage_request("plan", request, state, settings.user_id, settings.fake_llm)

    async def idea_digest_route(request: Request) -> Response:
        from .idea_digest import handle_digest_request

        return await handle_digest_request(request, state, settings.user_id, settings.fake_llm)

    async def idea_intake_route(request: Request) -> Response:
        from .idea_intake import handle_intake_request

        return await handle_intake_request(request, state, settings.user_id, settings.fake_llm)

    # ---------- settings ----------
    def _validation_error(e: ValidationError) -> Response:
        msgs = [
            f"{'.'.join(str(p) for p in err['loc'])}: {err['msg']}" for err in e.errors(include_input=False)
        ]
        return _json(422, {"error": "invalid request", "messages": msgs})

    def _settings_failure(e: Exception) -> Response:
        """Every failure of a settings route is a JSON response, never plain text."""
        if isinstance(e, SettingsError):
            return _json(
                e.status,
                {
                    "error": "invalid request" if e.status == 422 else str(e.messages[0]),
                    "messages": e.messages,
                },
            )
        if _is_vault_error(e):
            return _json(503, {"error": "vault unavailable", "messages": [_safe_message(e)]})
        if isinstance(e, TimeoutError):
            return _json(504, {"error": "timeout", "messages": ["the settings operation timed out"]})
        if isinstance(e, ValidationError | json.JSONDecodeError):
            return _json(500, {"error": "settings unavailable", "messages": ["stored settings are invalid"]})
        log.warning("settings route failed: %s", type(e).__name__)
        return _json(500, {"error": "internal error", "messages": [type(e).__name__]})

    async def _settings_call(
        request: Request,
        model: Any,
        fn: Callable[[SettingsService, Any], Any],
        status: int = 200,
        body_required: bool = True,
    ) -> Response:
        parsed: Any = None
        if body_required:
            raw = await _read_body(request)
            if raw is None:
                return _json(413, {"error": "body too large"})
            try:
                parsed = model.model_validate_json(raw)
            except ValidationError as e:
                if any(err["type"] == "json_invalid" for err in e.errors(include_input=False)):
                    return _json(400, {"error": "invalid json"})
                return _validation_error(e)
        try:
            svc = await state.ensure_settings()
            if svc is None:
                return _json(
                    503,
                    {"error": "vault unavailable", "messages": [state.settings_error or "vault unavailable"]},
                )
            result = fn(svc, parsed)
            if asyncio.iscoroutine(result):
                result = await result
            return _json(status, result.dump())
        except Exception as e:
            return _settings_failure(e)

    async def get_settings(request: Request) -> Response:
        return await _settings_call(
            request, None, lambda svc, _: svc.load(settings.user_id), body_required=False
        )

    async def create_provider(request: Request) -> Response:
        return await _settings_call(
            request, ProviderWrite, lambda svc, b: svc.upsert_provider(settings.user_id, b, create=True), 201
        )

    async def update_provider(request: Request) -> Response:
        """Replace a provider's settings. An omitted `apiKey` keeps the stored key; omitted `headers` /
        `models` / `toolMode` keep their stored values."""
        pid = request.path_params["provider_id"]

        def apply(svc: SettingsService, b: ProviderWrite) -> Any:
            if b.id != pid:
                raise SettingsError(422, "id: must match the id in the URL")
            return svc.upsert_provider(settings.user_id, b, create=False)

        return await _settings_call(request, ProviderWrite, apply)

    async def delete_provider(request: Request) -> Response:
        pid = request.path_params["provider_id"]
        return await _settings_call(
            request, None, lambda svc, _: svc.delete_provider(settings.user_id, pid), body_required=False
        )

    async def test_provider(request: Request) -> Response:
        pid = request.path_params["provider_id"]
        return await _settings_call(
            request, None, lambda svc, _: svc.test_provider(settings.user_id, pid), body_required=False
        )

    async def put_tiers(request: Request) -> Response:
        return await _settings_call(request, TierMap, lambda svc, b: svc.set_tiers(settings.user_id, b))

    async def put_limits(request: Request) -> Response:
        return await _settings_call(request, Limits, lambda svc, b: svc.set_limits(settings.user_id, b))

    async def put_search(request: Request) -> Response:
        return await _settings_call(request, SearchWrite, lambda svc, b: svc.set_search(settings.user_id, b))

    @asynccontextmanager
    async def lifespan(app: Starlette):
        start: Callable[[], Awaitable[None]] | None = getattr(state.publisher, "start", None)
        if start is not None:
            await start()
        if settings.fake_search:
            _log.warning("MYE_FAKE_SEARCH=1: web search and fetch are OFFLINE FAKES serving made-up pages; "
                         "honoured only with the fake model or loopback providers; test use only")
        if state.settings_service is not None or not settings.fake_llm:
            await state.ensure_settings()  # keychain access happens off the event loop, once
        if not settings.fake_llm:
            try:  # once at startup, bounded: expire old pages and cap the on-disk cache
                from .page_cache import PageCache

                await asyncio.wait_for(PageCache().asweep(), timeout=10)
            except Exception:
                _log.warning("page cache sweep skipped")
            try:
                _search, _fetcher, backend = state.run_tools()
                if backend == "off":
                    _log.warning(
                        "web search is off: research findings will be estimates; add a search key in settings"
                    )
            except FakeSearchRefused as e:
                _log.warning("%s: runs will be refused until it is unset", e)
            except Exception:  # settings unreadable at startup must not stop the server
                _log.warning("could not determine the web search backend at startup")
        try:
            state.profile.start()  # resume documents left queued or processing by the previous run
        except Exception:  # an unreadable profile.db must not stop the server
            _log.warning("could not resume profile documents at startup")
        try:
            yield
        finally:
            with contextlib.suppress(Exception):
                await state.profile.stop()  # interrupted documents stay queued for the next start
            await state.chat_service.aclose()
            tasks = [r.task for r in state.runs.values() if r.active and r.task is not None]
            for t in tasks:
                t.cancel()
            if tasks:
                await asyncio.gather(*tasks, return_exceptions=True)
            for r in list(state.runs.values()):
                _settle_cancelled(state, r)
            for fn in ("flush", "aclose"):
                f = getattr(state.publisher, fn, None)
                if f is not None:
                    with contextlib.suppress(Exception):
                        await f()
            with contextlib.suppress(Exception):
                await aclose_shared()

    from mye_profile.app import create_profile_app
    from mye_profile.service import ProfileService

    state.profile = ProfileService(router=state.get_router, engine=state.get_engine)

    from .chat import chat_routes

    routes = [
        Route("/health", health, methods=["GET"]),
        Route("/v1/runs", start_run, methods=["POST"]),
        Route("/v1/runs/{run_id}", get_run, methods=["GET"]),
        Route("/v1/runs/{run_id}/cancel", cancel_run, methods=["POST"]),
        Route("/v1/personas", list_personas, methods=["GET"]),
        Route("/internal/answers/evaluate", evaluate_answer_route, methods=["POST"]),
        Route("/internal/answers/rescore", rescore_route, methods=["POST"]),
        Route("/internal/stages/prototype", stage_prototype_route, methods=["POST"]),
        Route("/internal/stages/plan", stage_plan_route, methods=["POST"]),
        Route("/internal/ideas/digest", idea_digest_route, methods=["POST"]),
        Route("/internal/ideas/intake", idea_intake_route, methods=["POST"]),
        Route("/v1/settings", get_settings, methods=["GET"]),
        Route("/v1/settings/providers", create_provider, methods=["POST"]),
        Route("/v1/settings/providers/{provider_id}", update_provider, methods=["PUT"]),
        Route("/v1/settings/providers/{provider_id}", delete_provider, methods=["DELETE"]),
        Route("/v1/settings/providers/{provider_id}/test", test_provider, methods=["POST"]),
        Route("/v1/settings/tiers", put_tiers, methods=["PUT"]),
        Route("/v1/settings/limits", put_limits, methods=["PUT"]),
        Route("/v1/settings/search", put_search, methods=["PUT"]),
        *chat_routes(state),
        Mount("/", app=create_profile_app(state.profile)),
    ]
    app = Starlette(
        routes=routes,
        lifespan=lifespan,
        middleware=[
            Middleware(HostCheck, port=settings.port),
            Middleware(InternalAuth, token=settings.internal_token),
        ],
    )
    app.state.mye = state
    return app
