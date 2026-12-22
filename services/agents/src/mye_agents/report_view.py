"""Run-local read model of the report: base report + data ops of patches proposed in earlier waves.

Not a writer: the platform's report of record is owned by services/api. This view exists so that wave N
personas can `report_read` what waves < N proposed, and so patches can be rebased before they are sent to
the API. It applies data ops only (findings, assumptions, sources, scenario, thesis). Score ops
(setScore, adjustScore) are never evaluated here (no arithmetic outside engines); they are kept as pending.
Implemented in WP5b.
"""

from __future__ import annotations

from typing import Any

from mye_kit.contracts import ReportPatch


class ReportView:
    def __init__(self, report: dict[str, Any]) -> None:
        raise NotImplementedError

    @property
    def version(self) -> int:
        raise NotImplementedError

    def snapshot(self) -> dict[str, Any]:
        """Deep copy of the current state; personas of one wave all read the same snapshot (isolation)."""
        raise NotImplementedError

    def rebase(self, patch: ReportPatch) -> ReportPatch:
        """Return a copy of `patch` ready to apply on top of the current state:
        - baseVersion = current version
        - addSource whose URL already exists -> dropped, references remapped to the existing id
        - addSource with a new URL -> next free source id, references remapped
        - cited findings' sourceIds rewritten through that map
        """
        raise NotImplementedError

    def apply_data_ops(self, patch: ReportPatch, new_version: int) -> list[dict[str, Any]]:
        """Apply data ops of an already-rebased patch, set version = new_version, return pending score ops."""
        raise NotImplementedError


class SnapshotReader:
    """ReportReader (tools.registry protocol) over a frozen snapshot."""

    def __init__(self, snapshot: dict[str, Any]) -> None:
        self._snapshot = snapshot

    def read(self, idea_id: str) -> dict[str, Any]:
        return self._snapshot
