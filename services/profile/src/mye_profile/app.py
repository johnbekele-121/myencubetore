"""Starlette sub-app for /v1/profile/*. Mounted (and authenticated) by mye_agents.server."""

from __future__ import annotations

from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route


async def health(request: Request) -> JSONResponse:
    return JSONResponse({"ok": True})


def create_profile_app() -> Starlette:
    return Starlette(routes=[Route("/v1/profile/health", health, methods=["GET"])])
