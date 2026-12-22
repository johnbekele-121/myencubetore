"""Starlette sub-app for /v1/profile/*. Mounted (and authenticated) by mye_agents.server."""

from __future__ import annotations

import logging
from typing import Any

from pydantic import ValidationError
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from .extract import ExtractionError
from .models import MAX_IMPORT_CHARS, ImportRequest, MergeRequest
from .service import EngineMissing, MergeRefused, ProfileService, TooManyPending

log = logging.getLogger(__name__)
MAX_BODY = MAX_IMPORT_CHARS * 4 + 4096  # JSON escaping headroom
_MARKETS = {"PL", "US", "UK", "EU", "*"}
_FUNDING = {"bootstrapped", "angel", "vc", "grant"}


def _err(status: int, code: str, message: str, **extra: Any) -> JSONResponse:
    return JSONResponse({"error": {"code": code, "message": message}, **extra}, status_code=status)


async def _body(request: Request) -> bytes | None:
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > MAX_BODY:
        return None
    raw = b""
    async for chunk in request.stream():
        raw += chunk
        if len(raw) > MAX_BODY:
            return None
    return raw


def create_profile_app(service: ProfileService | None = None) -> Starlette:
    svc = service or ProfileService()

    async def liveness(request: Request) -> JSONResponse:
        return JSONResponse({"ok": True})

    async def import_route(request: Request) -> JSONResponse:
        raw = await _body(request)
        if raw is None:
            return _err(413, "too_large", f"body exceeds the {MAX_IMPORT_CHARS} character import limit")
        try:
            req = ImportRequest.model_validate_json(raw)
        except ValidationError as e:  # field locations only: never echo the submitted text
            return _err(422, "invalid_request", "invalid import request: " + ", ".join(
                ".".join(str(p) for p in x["loc"]) + " " + x["type"] for x in e.errors()))
        try:
            return JSONResponse(await svc.import_text(req))
        except TooManyPending:
            return _err(409, "too_many_pending", "review or remove pending facts before importing more")
        except ExtractionError:
            return _err(502, "extraction_failed", "the model returned no usable facts; nothing was stored")
        except Exception as e:
            name = type(e).__name__
            if name in ("NoProviderAvailable", "AuthError"):
                return _err(503, "no_provider", "no model provider is available for the fast tier")
            if name == "BudgetExceeded":
                return _err(429, "budget", "daily token budget reached")
            log.warning("profile import failed: %s", name)
            return _err(500, "internal", "import failed")

    async def list_facts(request: Request) -> JSONResponse:
        status = request.query_params.get("status")
        if status not in (None, "pending", "confirmed"):
            return _err(422, "invalid_request", "status must be pending or confirmed")
        return JSONResponse({"facts": svc.store.facts(status), "imports": svc.store.import_log(10)})

    async def confirm(request: Request) -> JSONResponse:
        f = svc.store.confirm(request.path_params["fact_id"])
        return JSONResponse(f) if f else _err(404, "not_found", "no such fact")

    async def remove(request: Request) -> JSONResponse:
        ok = svc.store.remove(request.path_params["fact_id"])
        return JSONResponse({"ok": True}) if ok else _err(404, "not_found", "no such fact")

    async def merge(request: Request) -> JSONResponse:
        raw = await _body(request)
        try:
            req = MergeRequest.model_validate_json(raw or b"")
        except ValidationError:
            return _err(422, "invalid_request", "ids (2-20) and text (max 300 chars) are required")
        try:
            f = svc.merge(req.ids, req.text)
        except MergeRefused as e:
            return _err(422, "merge_refused", str(e))
        return JSONResponse(f) if f else _err(404, "not_found", "unknown or duplicate fact ids")

    async def graph(request: Request) -> JSONResponse:
        return JSONResponse(svc.store.graph())

    def _scenario(request: Request) -> tuple[str, str] | None:
        market = request.query_params.get("market", "PL")
        funding = request.query_params.get("funding", "bootstrapped")
        return (market, funding) if market in _MARKETS and funding in _FUNDING else None

    async def coverage(request: Request) -> JSONResponse:
        idea = request.query_params.get("ideaId", "")
        sc = _scenario(request)
        if not idea or len(idea) > 64 or sc is None:
            return _err(422, "invalid_request", "ideaId is required; market and funding must be known values")
        try:
            return JSONResponse(svc.coverage(idea, *sc))
        except KeyError:
            return _err(404, "unknown_idea", "the coverage engine has no requirements for this idea")
        except (EngineMissing, RuntimeError):
            return _err(503, "engine_unavailable", "the coverage engine is unavailable")

    async def agent_context(request: Request) -> JSONResponse:
        sc = _scenario(request)
        if sc is None:
            return _err(422, "invalid_request", "market and funding must be known values")
        try:
            return JSONResponse(svc.agent_context(request.query_params.get("ideaId") or None, *sc))
        except (EngineMissing, RuntimeError):
            return _err(503, "engine_unavailable", "the engine is unavailable")

    return Starlette(routes=[
        Route("/v1/profile/health", liveness, methods=["GET"]),
        Route("/v1/profile/import", import_route, methods=["POST"]),
        Route("/v1/profile/facts", list_facts, methods=["GET"]),
        Route("/v1/profile/facts/merge", merge, methods=["POST"]),
        Route("/v1/profile/facts/{fact_id}/confirm", confirm, methods=["POST"]),
        Route("/v1/profile/facts/{fact_id}", remove, methods=["DELETE"]),
        Route("/v1/profile/graph", graph, methods=["GET"]),
        Route("/v1/profile/coverage", coverage, methods=["GET"]),
        Route("/v1/profile/agent-context", agent_context, methods=["GET"]),
    ])
