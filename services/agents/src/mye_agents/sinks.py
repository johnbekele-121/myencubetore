"""Where proposed patches go. The orchestrator calls a sink; only services/api ever writes a report.

- BundleSink: offline/CLI. Keeps a ReportView, records every rebased patch, writes a run bundle (JSON).
- HttpApiSink: services/api over HTTP (`POST /v1/reports/:ideaId/versions` for v1,
  `POST /v1/reports/:ideaId/patches` for patches). On 409 it refreshes the base version and retries once.
Implemented in WP5b.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Protocol

from mye_kit.contracts import ReportPatch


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
        raise NotImplementedError

    async def init_report(self, report: dict[str, Any]) -> int:
        raise NotImplementedError

    async def read(self, idea_id: str) -> dict[str, Any]:
        raise NotImplementedError

    async def apply(self, patch: ReportPatch) -> Applied:
        raise NotImplementedError

    def bundle(self) -> dict[str, Any]:
        """{report, patches: [...], pendingScoreOps: [...]} — what the CLI writes with --out."""
        raise NotImplementedError


class HttpApiSink:
    def __init__(self, base_url: str, *, token: str | None = None, user_id: str = "local") -> None:
        raise NotImplementedError

    async def init_report(self, report: dict[str, Any]) -> int:
        raise NotImplementedError

    async def read(self, idea_id: str) -> dict[str, Any]:
        raise NotImplementedError

    async def apply(self, patch: ReportPatch) -> Applied:
        raise NotImplementedError
