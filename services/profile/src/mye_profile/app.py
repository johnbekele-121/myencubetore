"""Starlette sub-app for /v1/profile/*. Mounted (and authenticated) by mye_agents.server."""

from __future__ import annotations

import logging
import re
from typing import Any

from mye_kit.contracts import ProfileQuestionAnswer
from pydantic import ValidationError
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from .models import MAX_IMPORT_CHARS, ImportRequest, MergeRequest
from .service import (
    EngineMissing,
    MergeRefused,
    ProfileService,
    QuestionProblem,
    TooManyDocuments,
    TooManyPending,
)
from .store import QuestionOpen

log = logging.getLogger(__name__)
MAX_BODY = MAX_IMPORT_CHARS * 4 + 4096  # JSON escaping headroom
_DOC_ID = re.compile(r"d_[a-f0-9]{8,32}")
_Q_ID = re.compile(r"q_[a-f0-9]{8,32}")
_MARKETS = {"PL", "US", "UK", "EU", "*"}
_FUNDING = {"bootstrapped", "angel", "vc", "grant"}


def _json(body: Any, status: int = 200) -> JSONResponse:
    """Document responses can hold imported text: keep them out of browser and proxy caches."""
    return JSONResponse(body, status_code=status, headers={"cache-control": "no-store"})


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
            outcome, doc = await svc.submit(req)
        except TooManyPending:
            return _err(409, "too_many_pending", "review or remove pending facts before importing more")
        except TooManyDocuments as e:
            return _err(409, "too_many_documents", str(e))
        # requeued: processed again, so reused=false
        status = 200 if outcome == "reused" else 202
        return _json({"document": doc, "reused": outcome == "reused"}, status)

    def _doc_id(request: Request) -> str | None:
        did = request.path_params["doc_id"]
        return did if _DOC_ID.fullmatch(did) else None

    async def list_documents(request: Request) -> JSONResponse:
        return _json({"documents": svc.store.documents()})

    async def get_document(request: Request) -> JSONResponse:
        did = _doc_id(request)
        doc = svc.store.document(did, text=True) if did else None
        return _json(doc) if doc else _err(404, "not_found", "no such document")

    async def retry_document(request: Request) -> JSONResponse:
        did = _doc_id(request)
        if did is None or svc.store.document(did) is None:
            return _err(404, "not_found", "no such document")
        outcome, doc = svc.retry(did)
        if outcome == "busy":
            return _err(409, "too_many_documents", "wait for queued documents to finish first")
        if doc is None:
            return _err(409, "not_retryable", "only failed documents can be retried")
        return _json({"document": doc, "reused": False}, 202)

    async def delete_document(request: Request) -> JSONResponse:
        did = _doc_id(request)
        out = svc.store.delete_document(did) if did else "missing"
        if out == "missing":
            return _err(404, "not_found", "no such document")
        if out == "busy":
            return _err(409, "document_busy", "the document is still being processed")
        return JSONResponse({"ok": True})

    async def list_facts(request: Request) -> JSONResponse:
        status = request.query_params.get("status")
        if status not in (None, "pending", "confirmed"):
            return _err(422, "invalid_request", "status must be pending or confirmed")
        return JSONResponse({"facts": svc.store.facts(status), "imports": svc.store.import_log(10)})

    async def confirm(request: Request) -> JSONResponse:
        try:
            f = svc.store.confirm(request.path_params["fact_id"])
        except QuestionOpen as e:
            return _err(409, "question_open", "answer or dismiss the open question about this fact first",
                        questionIds=e.ids)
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

    async def list_questions(request: Request) -> JSONResponse:
        status = request.query_params.get("status", "open")
        if status not in ("open", "all"):
            return _err(422, "invalid_request", "status must be open or all")
        questions, open_n = svc.store.questions(status)
        return _json({"questions": questions, "open": open_n})

    def _q_id(request: Request) -> str | None:
        qid = request.path_params["question_id"]
        return qid if _Q_ID.fullmatch(qid) else None

    async def answer_question(request: Request) -> JSONResponse:
        qid = _q_id(request)
        if qid is None:
            return _err(404, "not_found", "no such question")
        raw = await _body(request)
        try:
            body = ProfileQuestionAnswer.model_validate_json(raw or b"")
        except ValidationError:  # field names only: never echo the answer
            return _err(422, "invalid_request", "send one selected option value or text")
        try:
            result = await svc.answer_question(qid, body.selected[0] if body.selected else None, body.text)
        except QuestionProblem as e:
            return _err(e.status, e.code, e.message)
        return _json(result)

    async def dismiss_question(request: Request) -> JSONResponse:
        qid = _q_id(request)
        if qid is None:
            return _err(404, "not_found", "no such question")
        try:
            return _json(await svc.dismiss_question(qid))
        except QuestionProblem as e:
            return _err(e.status, e.code, e.message)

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
        Route("/v1/profile/documents", list_documents, methods=["GET"]),
        Route("/v1/profile/documents/{doc_id}/retry", retry_document, methods=["POST"]),
        Route("/v1/profile/documents/{doc_id}", get_document, methods=["GET"]),
        Route("/v1/profile/documents/{doc_id}", delete_document, methods=["DELETE"]),
        Route("/v1/profile/facts", list_facts, methods=["GET"]),
        Route("/v1/profile/facts/merge", merge, methods=["POST"]),
        Route("/v1/profile/facts/{fact_id}/confirm", confirm, methods=["POST"]),
        Route("/v1/profile/facts/{fact_id}", remove, methods=["DELETE"]),
        Route("/v1/profile/questions", list_questions, methods=["GET"]),
        Route("/v1/profile/questions/{question_id}/answer", answer_question, methods=["POST"]),
        Route("/v1/profile/questions/{question_id}/dismiss", dismiss_question, methods=["POST"]),
        Route("/v1/profile/graph", graph, methods=["GET"]),
        Route("/v1/profile/coverage", coverage, methods=["GET"]),
        Route("/v1/profile/agent-context", agent_context, methods=["GET"]),
    ])
