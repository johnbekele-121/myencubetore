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
import os
import uuid
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Mapping
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

from mye_kit.contracts import RejectedPatch, RunError, RunStartRequest, RunStartResponse, RunStatus
from mye_kit.redact import redact, register_secret
from pydantic import ValidationError
from starlette.applications import Starlette
from starlette.middleware import Middleware
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Mount, Route
from starlette.types import ASGIApp, Receive, Scope, Send

from .fakes import FakeFetcher, FakeGraph, FakeSearch, fake_engine
from .llm.http import aclose_shared
from .orchestrator import Pipeline, RunRequest, ToolDeps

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
    user_id: str = "local"
    port: int = 4600

    def __post_init__(self) -> None:
        if len(self.internal_token) < MIN_TOKEN_LENGTH:
            raise ValueError(
                f"MYE_INTERNAL_TOKEN is required and must be at least {MIN_TOKEN_LENGTH} characters")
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
            run_id=self.run_id, idea_id=self.idea_id, state=self.state,  # type: ignore[arg-type]
            started_at=self.started_at, ended_at=self.ended_at, version=self.version,
            failed=self.failed, rejected=self.rejected, tokens_in=self.tokens_in,
            tokens_out=self.tokens_out, cost_usd=self.cost_usd, cost_known=self.cost_known,
            error=self.error)

    @property
    def active(self) -> bool:
        return self.state in ("queued", "running")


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
                    supplied = v[len(prefix):].strip()
                break
        if not hmac.compare_digest(supplied, self._token):
            await _json(401, {"error": "unauthorized"})(scope, receive, send)
            return
        await self.app(scope, receive, send)


def _default_router_factory(settings: ServerSettings) -> Any:
    from .pipeline import build_router

    return build_router(settings.fake_llm)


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


class _State:
    def __init__(self, settings: ServerSettings, router_factory: Callable[[], Any],
                 sink_factory: Callable[[], Any], publisher: Any,
                 engine_factory: Callable[[], Any]) -> None:
        self.settings = settings
        self.router_factory = router_factory
        self.sink_factory = sink_factory
        self.publisher = _TerminalTracker(publisher)
        self.engine_factory = engine_factory
        self.router: Any = None
        self.engine: Any = None
        self.runs: OrderedDict[str, RunRecord] = OrderedDict()

    def get_router(self) -> Any:
        if self.router is None:
            self.router = self.router_factory()
        return self.router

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


async def _execute(state: _State, rec: RunRecord, req: RunRequest) -> None:
    rec.state = "running"
    try:
        pipe = Pipeline(
            router=state.get_router(), publisher=state.publisher, sink=state.sink_factory(),
            tools=ToolDeps(engine=state.get_engine(), search=FakeSearch(), fetcher=FakeFetcher(),
                           graph=FakeGraph()))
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
        RejectedPatch(persona=r["persona"], error=redact(str(r.get("error")))[:500])
        for r in result.rejected
    ]
    rec.tokens_in, rec.tokens_out = result.usage.input_tokens, result.usage.output_tokens
    rec.cost_usd, rec.cost_known = result.cost_usd, result.cost_known
    if result.ok:
        _finish(rec, "done")
    else:
        code = result.error_code if result.error_code in ("budget", "provider", "timeout", "validation") \
            else "internal"
        _finish(rec, "error", RunError(code=code, message=redact(result.error or "run failed")[:500]))  # type: ignore[arg-type]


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
) -> Starlette:
    """provider_factory returns a Router (lazy, once); sink_factory returns a PatchSink per run."""
    state = _State(
        settings,
        provider_factory or (lambda: _default_router_factory(settings)),
        sink_factory or (lambda: _default_sink_factory(settings)),
        publisher if publisher is not None else _default_publisher_factory(settings),
        engine_factory or (lambda: _default_engine_factory(settings)),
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
            msgs = [f"{'.'.join(str(p) for p in err['loc'])}: {err['msg']}" for err in e.errors()]
            return _json(422, {"error": "invalid request", "messages": msgs})
        if len(body.raw.strip()) < 10:
            return _json(422, {"error": "invalid request",
                               "messages": ["raw: need at least 10 non-whitespace-padded characters"]})
        if body.personas is not None:
            from .personas import load_all

            unknown = sorted(set(body.personas) - set(load_all()))
            if unknown:
                return _json(422, {"error": "invalid request",
                                   "messages": [f"personas: unknown persona(s) {', '.join(unknown)}"]})
        if state.active_count() >= settings.max_runs:
            return _json(429, {"error": "busy"})
        run_id = f"run-{uuid.uuid4().hex[:12]}"
        rec = RunRecord(run_id=run_id, idea_id=body.idea_id, started_at=_now())
        req = RunRequest(run_id=run_id, idea_id=body.idea_id, user_id=settings.user_id, raw_idea=body.raw,
                         scenario=body.scenario.dump(), personas=body.personas)
        state.track(rec)
        rec.task = asyncio.create_task(_execute(state, rec, req), name=run_id)
        return _json(202, RunStartResponse(run_id=run_id, idea_id=body.idea_id).dump())

    async def get_run(request: Request) -> Response:
        rec = state.runs.get(request.path_params["run_id"])
        if rec is None:
            return _json(404, {"error": "not found"})
        return _json(200, rec.status().dump())

    async def cancel_run(request: Request) -> Response:
        rec = state.runs.get(request.path_params["run_id"])
        if rec is None:
            return _json(404, {"error": "not found"})
        if rec.active and rec.task is not None:
            rec.task.cancel()
            await asyncio.gather(rec.task, return_exceptions=True)
            _settle_cancelled(state, rec)
        return _json(200, rec.status().dump())

    @asynccontextmanager
    async def lifespan(app: Starlette):
        start: Callable[[], Awaitable[None]] | None = getattr(state.publisher, "start", None)
        if start is not None:
            await start()
        try:
            yield
        finally:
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

    routes = [
        Route("/health", health, methods=["GET"]),
        Route("/v1/runs", start_run, methods=["POST"]),
        Route("/v1/runs/{run_id}", get_run, methods=["GET"]),
        Route("/v1/runs/{run_id}/cancel", cancel_run, methods=["POST"]),
        Mount("/", app=create_profile_app()),
    ]
    app = Starlette(routes=routes, lifespan=lifespan,
                    middleware=[Middleware(HostCheck, port=settings.port),
                                Middleware(InternalAuth, token=settings.internal_token)])
    app.state.mye = state
    return app
