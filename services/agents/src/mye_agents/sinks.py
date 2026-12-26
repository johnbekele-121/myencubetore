"""Where proposed patches go. The orchestrator calls a sink; only services/api ever writes a report.

- BundleSink: offline/CLI. Keeps a ReportView, records every rebased patch, writes a run bundle (JSON). It
  behaves like the API for scoring: version 1 gets `scoringModel: 2` with every dimension unassessed, and each
  patch goes through the engine's `score.applyPatch`, whose assessment it keeps.
- HttpApiSink: services/api over HTTP (`POST /v1/reports/:ideaId/versions` for v1,
  `POST /v1/reports/:ideaId/patches` for patches). On 409 it refreshes the base version and retries once.
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol
from urllib.parse import urlparse

import httpx
from mye_kit.contracts import CitedGrounding, ReportPatch
from mye_kit.engine import EngineClient, EngineError, InProcessTransport

from mye_agents.report_view import ReportView


@dataclass(frozen=True)
class Applied:
    ok: bool
    version: int  # report version after the apply (unchanged when ok is False)
    error: str | None = None
    assessment: dict[str, Any] | None = None  # engine Assessment after the apply (BundleSink only)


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

    # Optional: `async def ensure_idea(self, idea_id: str, raw: str) -> None` makes sure the idea exists
    # before init_report (HttpApiSink only; BundleSink's is a no-op). The orchestrator calls it if present.


class BundleSink:
    def __init__(self, out: Path | None = None, engine: EngineClient | None = None) -> None:
        self.out = out
        self.view: ReportView | None = None
        self.assessment: dict[str, Any] | None = None
        self._engine = engine
        self._patches: list[dict[str, Any]] = []

    def _engine_client(self) -> EngineClient:
        if self._engine is None:
            self._engine = EngineClient(InProcessTransport())
        return self._engine

    def _need_view(self) -> ReportView:
        if self.view is None:
            raise RuntimeError("init_report has not been called")
        return self.view

    async def init_report(self, report: dict[str, Any]) -> int:
        """Version 1 exactly as the API stores it: scoringModel 2, every dimension unassessed."""
        stamped = {**report, "scoringModel": 2,
                   "dimensions": [{**d, "assessed": False} for d in report.get("dimensions", [])]}
        self.view = ReportView(stamped)
        try:
            self.assessment = self._engine_client().call("score.assess", {"report": stamped})
        except EngineError as e:
            raise RuntimeError(f"score.assess failed: {str(e)[:200]}") from None
        return 1

    async def ensure_idea(self, idea_id: str, raw: str) -> None:
        return None

    async def read(self, idea_id: str) -> dict[str, Any]:
        return self._need_view().snapshot()

    @staticmethod
    def _violations(report: dict[str, Any], patch: ReportPatch) -> list[str]:
        """Mirror of the API's checks so offline results match what the API would land."""
        source_ids = {s["id"] for s in report.get("sources", [])}
        for op in patch.ops:
            if op.op == "addSource":
                source_ids.add(op.source.id)
        finding_ids = {f["id"] for f in report.get("findings", [])}
        dims = {d["key"] for d in report.get("dimensions", [])}
        assumptions = {a["id"] for a in report.get("assumptions", [])}
        out: list[str] = []
        for op in patch.ops:
            match op.op:
                case "addFinding":
                    f = op.finding
                    if f.id in finding_ids:
                        out.append(f"{f.id}: duplicate finding id")
                    finding_ids.add(f.id)
                    if isinstance(f.grounding, CitedGrounding):
                        missing = [i for i in f.grounding.source_ids if i not in source_ids]
                        if missing:
                            out.append(f"{f.id}: cites unknown source(s) {', '.join(map(str, missing))}")
                case "removeFinding":
                    finding_ids.discard(op.finding_id)
                case "setScore" | "adjustScore":
                    if op.dimension not in dims:
                        out.append(f"unknown dimension {op.dimension}")
                case "setAssumption":
                    if op.assumption_id not in assumptions and not op.text:
                        out.append(f"setAssumption {op.assumption_id}: new assumption needs text")
                    assumptions.add(op.assumption_id)
        return out

    async def apply(self, patch: ReportPatch) -> Applied:
        view = self._need_view()
        if patch.base_version != view.version:
            return Applied(ok=False, version=view.version, error="stale baseVersion")
        report = view.snapshot()
        problems = self._violations(report, patch)
        if problems:
            return Applied(ok=False, version=view.version, error="; ".join(problems)[:300])
        try:
            out = self._engine_client().call("score.applyPatch", {"report": report, "patch": patch.dump()})
        except EngineError as e:
            return Applied(ok=False, version=view.version, error=str(e)[:300])
        view.replace(out["report"])
        self.assessment = out["assessment"]
        self._patches.append(patch.dump())
        return Applied(ok=True, version=view.version, assessment=self.assessment)

    def bundle(self) -> dict[str, Any]:
        """{report, patches: [...], assessment, warnings: [...]} (CLI --out)."""
        view = self._need_view()
        return {
            "report": view.snapshot(),
            "patches": list(self._patches),
            "assessment": self.assessment,
            "warnings": list(view.warnings),
        }

    def write(self) -> Path | None:
        if self.out is None:
            return None
        self.out.parent.mkdir(parents=True, exist_ok=True)
        self.out.write_text(json.dumps(self.bundle(), indent=2, ensure_ascii=False))
        return self.out


_LOOPBACK = frozenset({"127.0.0.1", "::1", "localhost"})
_RETRY_STATUS = frozenset({502, 503, 504})
_ATTEMPTS = 3


class ApiUnavailable(RuntimeError):
    """Transient API failure that survived the retries."""

    def __init__(self, detail: str, label: str) -> None:
        super().__init__(detail)
        self.label = label


class HttpApiSink:
    def __init__(
        self,
        base_url: str,
        *,
        token: str | None = None,
        user_id: str = "local",
        client: httpx.AsyncClient | None = None,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    ) -> None:
        parsed = urlparse(base_url)
        if parsed.scheme != "https" and (parsed.hostname or "") not in _LOOPBACK:
            raise ValueError("refusing to send credentials over non-https to a non-loopback host")
        self._sleep = sleep
        self._base = base_url.rstrip("/")
        self._headers = {"x-mye-user": user_id}
        if token:
            self._headers["authorization"] = f"Bearer {token}"
        self._client = client
        self._timeout = httpx.Timeout(30.0)

    def _http(self) -> httpx.AsyncClient:
        if self._client is None:
            from mye_agents.llm.http import loopback_shared_client

            self._client = loopback_shared_client()
        return self._client

    async def _send(self, method: str, path: str, body: dict[str, Any] | None = None) -> httpx.Response:
        url = f"{self._base}{path}"
        for attempt in range(_ATTEMPTS):
            last = attempt == _ATTEMPTS - 1
            try:
                resp = await self._http().request(
                    method, url, json=body, headers=self._headers, timeout=self._timeout
                )
            except httpx.HTTPError as e:
                if last:
                    raise ApiUnavailable(
                        f"api transport error on {method} {path}: {type(e).__name__}", "transport error"
                    ) from None
            else:
                if resp.status_code in _RETRY_STATUS:
                    if last:
                        raise ApiUnavailable(
                            f"api error {resp.status_code} on {method} {path}", str(resp.status_code)
                        )
                elif resp.status_code >= 500:
                    raise RuntimeError(f"api error {resp.status_code} on {method} {path}")
                else:
                    return resp
            await self._sleep(0.5 * (2**attempt))
        raise AssertionError("unreachable")  # pragma: no cover

    async def ensure_idea(self, idea_id: str, raw: str) -> None:
        """Create the idea only if it does not exist; a concurrent create (409) counts as success."""
        resp = await self._send("GET", f"/v1/ideas/{idea_id}")
        if resp.status_code == 200:
            return
        if resp.status_code != 404:
            raise RuntimeError(f"cannot read idea: {resp.status_code} {self._message(resp)}")
        resp = await self._send("POST", "/v1/ideas", {"id": idea_id, "raw": raw})
        if resp.status_code == 409:
            return
        if resp.status_code >= 400:
            raise RuntimeError(f"create idea failed: {resp.status_code} {self._message(resp)}")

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
        try:
            return await self._apply(patch)
        except ApiUnavailable as e:
            return Applied(ok=False, version=patch.base_version, error=f"api unavailable ({e.label})")

    async def _apply(self, patch: ReportPatch) -> Applied:
        path = f"/v1/reports/{patch.idea_id}/patches"
        resp = await self._send("POST", path, patch.dump())
        if resp.status_code == 409:
            latest = int(self._report_of(await self._latest(patch.idea_id))["version"])
            patch = patch.model_copy(update={"base_version": latest})
            resp = await self._send("POST", path, patch.dump())
        if resp.status_code >= 400:
            return Applied(ok=False, version=patch.base_version, error=self._message(resp))
        return Applied(ok=True, version=int(self._json(resp)["version"]))
