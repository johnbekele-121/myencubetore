"""Where proposed patches go. The orchestrator calls a sink; only services/api ever writes a report.

- BundleSink: offline/CLI. Keeps a ReportView, records every rebased patch, writes a run bundle (JSON).
- HttpApiSink: services/api over HTTP (`POST /v1/reports/:ideaId/versions` for v1,
  `POST /v1/reports/:ideaId/patches` for patches). On 409 it refreshes the base version and retries once.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Protocol

import httpx
from mye_kit.contracts import ReportPatch

from mye_agents.report_view import ReportView


@dataclass(frozen=True)
class Applied:
    ok: bool
    version: int  # report version after the apply (unchanged when ok is False)
    error: str | None = None
    pending_score_ops: list[dict[str, Any]] = field(default_factory=list)


class PatchSink(Protocol):
    async def init_report(self, report: dict[str, Any]) -> int:
        """Store report v1 (system author). Returns the version (1)."""
        ...

    async def read(self, idea_id: str) -> dict[str, Any]:
        """Latest report state as seen by this sink."""
        ...

    async def apply(self, patch: ReportPatch) -> Applied:
        """Apply one patch whose baseVersion was set by the caller to the current version."""
        ...


class BundleSink:
    def __init__(self, out: Path | None = None) -> None:
        self.out = out
        self.view: ReportView | None = None
        self._patches: list[dict[str, Any]] = []
        self._pending: list[dict[str, Any]] = []

    def _need_view(self) -> ReportView:
        if self.view is None:
            raise RuntimeError("init_report has not been called")
        return self.view

    async def init_report(self, report: dict[str, Any]) -> int:
        self.view = ReportView(report)
        return 1

    async def read(self, idea_id: str) -> dict[str, Any]:
        return self._need_view().snapshot()

    async def apply(self, patch: ReportPatch) -> Applied:
        view = self._need_view()
        if patch.base_version != view.version:
            return Applied(ok=False, version=view.version, error="stale baseVersion")
        new = view.version + 1
        pending = view.apply_data_ops(patch, new)
        self._patches.append(patch.dump())
        self._pending.extend(pending)
        return Applied(ok=True, version=new, pending_score_ops=pending)

    def bundle(self) -> dict[str, Any]:
        """{report, patches: [...], pendingScoreOps: [...], warnings: [...]} (CLI --out)."""
        view = self._need_view()
        return {
            "report": view.snapshot(),
            "patches": list(self._patches),
            "pendingScoreOps": list(self._pending),
            "warnings": list(view.warnings),
        }

    def write(self) -> Path | None:
        if self.out is None:
            return None
        self.out.parent.mkdir(parents=True, exist_ok=True)
        self.out.write_text(json.dumps(self.bundle(), indent=2, ensure_ascii=False))
        return self.out


class HttpApiSink:
    def __init__(
        self,
        base_url: str,
        *,
        token: str | None = None,
        user_id: str = "local",
        client: httpx.AsyncClient | None = None,
    ) -> None:
        self._base = base_url.rstrip("/")
        self._headers = {"x-mye-user": user_id}
        if token:
            self._headers["authorization"] = f"Bearer {token}"
        self._client = client
        self._timeout = httpx.Timeout(30.0)

    def _http(self) -> httpx.AsyncClient:
        if self._client is None:
            from mye_agents.llm.http import shared_client

            self._client = shared_client()
        return self._client

    async def _send(self, method: str, path: str, body: dict[str, Any] | None = None) -> httpx.Response:
        url = f"{self._base}{path}"
        try:
            resp = await self._http().request(
                method, url, json=body, headers=self._headers, timeout=self._timeout
            )
        except httpx.HTTPError as e:
            raise RuntimeError(f"api transport error on {method} {path}: {type(e).__name__}") from None
        if resp.status_code >= 500:
            raise RuntimeError(f"api error {resp.status_code} on {method} {path}")
        return resp

    @staticmethod
    def _json(resp: httpx.Response) -> Any:
        try:
            return resp.json()
        except ValueError:
            return {}

    @staticmethod
    def _message(resp: httpx.Response) -> str:
        body = HttpApiSink._json(resp)
        msg = None
        if isinstance(body, dict):
            msg = body.get("message") or body.get("error")
        if not isinstance(msg, str) or not msg:
            msg = resp.text or f"http {resp.status_code}"
        return msg[:300]

    async def _latest(self, idea_id: str) -> dict[str, Any]:
        resp = await self._send("GET", f"/v1/reports/{idea_id}/versions/latest")
        if resp.status_code >= 400:
            raise RuntimeError(f"cannot read latest version: {resp.status_code} {self._message(resp)}")
        return self._json(resp)

    @staticmethod
    def _report_of(body: dict[str, Any]) -> dict[str, Any]:
        inner = body.get("report")
        return inner if isinstance(inner, dict) else body

    async def init_report(self, report: dict[str, Any]) -> int:
        idea_id = report["ideaId"]
        resp = await self._send("POST", f"/v1/reports/{idea_id}/versions", report)
        if resp.status_code == 409:
            return int(self._report_of(await self._latest(idea_id))["version"])
        if resp.status_code >= 400:
            raise RuntimeError(f"init report failed: {resp.status_code} {self._message(resp)}")
        return int(self._json(resp).get("version", 1))

    async def read(self, idea_id: str) -> dict[str, Any]:
        return self._report_of(await self._latest(idea_id))

    async def apply(self, patch: ReportPatch) -> Applied:
        path = f"/v1/reports/{patch.idea_id}/patches"
        resp = await self._send("POST", path, patch.dump())
        if resp.status_code == 409:
            latest = int(self._report_of(await self._latest(patch.idea_id))["version"])
            patch = patch.model_copy(update={"base_version": latest})
            resp = await self._send("POST", path, patch.dump())
        if resp.status_code >= 400:
            return Applied(ok=False, version=patch.base_version, error=self._message(resp))
        return Applied(ok=True, version=int(self._json(resp)["version"]))
