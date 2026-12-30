"""Run-local read model of the report: base report + data ops of patches proposed in earlier waves.

Not a writer: the platform's report of record is owned by services/api. This view exists so that wave N
personas can `report_read` what waves < N proposed, and so patches can be rebased before they are sent to
the API. It applies data ops only (findings, assumptions, sources, scenario, thesis, fit requirements). Score ops
(setScore, adjustScore) are never evaluated here (no arithmetic outside engines); they are kept as pending.
The sink's report of record (engine output or the API's) is adopted with `replace`.
"""

from __future__ import annotations

import copy
from typing import Any

from mye_kit.contracts import AddFinding, AddSource, CitedGrounding, ReportPatch


def normalize_url(url: str) -> str:
    u = url.strip().split("#", 1)[0]
    return u.rstrip("/")


class ReportView:
    def __init__(self, report: dict[str, Any]) -> None:
        self._report: dict[str, Any] = copy.deepcopy(report)
        self.warnings: list[str] = []

    @property
    def version(self) -> int:
        return int(self._report["version"])

    def replace(self, report: dict[str, Any]) -> None:
        """Adopt a report computed elsewhere (the engine's `score.applyPatch` output in BundleSink)."""
        self._report = copy.deepcopy(report)

    def snapshot(self) -> dict[str, Any]:
        """Deep copy of the current state; personas of one wave all read the same snapshot (isolation)."""
        return copy.deepcopy(self._report)

    def rebase(self, patch: ReportPatch) -> ReportPatch:
        """Return a copy of `patch` ready to apply on top of the current state:
        - baseVersion = current version
        - addSource whose URL already exists -> dropped, references remapped to the existing id
        - addSource with a new URL -> next free source id, references remapped
        - cited findings' sourceIds rewritten through that map
        """
        new = patch.model_copy(deep=True)
        new.base_version = self.version
        by_url: dict[str, int] = {normalize_url(s["url"]): s["id"] for s in self._report.get("sources", [])}
        next_id = max((s["id"] for s in self._report.get("sources", [])), default=0) + 1
        id_map: dict[int, int] = {}
        ops = []
        for op in new.ops:
            if isinstance(op, AddSource):
                key = normalize_url(op.source.url)
                if key in by_url:
                    id_map[op.source.id] = by_url[key]
                    continue  # duplicate: drop
                id_map[op.source.id] = next_id
                by_url[key] = next_id
                op.source.id = next_id
                next_id += 1
            ops.append(op)
        for op in ops:
            if isinstance(op, AddFinding) and isinstance(op.finding.grounding, CitedGrounding):
                mapped: list[int] = []
                for sid in op.finding.grounding.source_ids:
                    m = id_map.get(sid, sid)
                    if m not in mapped:
                        mapped.append(m)
                op.finding.grounding.source_ids = mapped
        new.ops = ops
        return new

    def apply_data_ops(self, patch: ReportPatch, new_version: int) -> list[dict[str, Any]]:
        """Apply data ops of an already-rebased patch, set version = new_version, return pending score ops."""
        r = self._report
        pending: list[dict[str, Any]] = []
        ids = {f["id"] for f in r["findings"]}
        for op in patch.ops:  # safety net, checked before anything is mutated
            if op.op == "addFinding":
                if op.finding.id in ids:
                    raise ValueError(f"duplicate finding id {op.finding.id}")
                ids.add(op.finding.id)
            elif op.op == "removeFinding":
                ids.discard(op.finding_id)
        for op in patch.ops:
            match op.op:
                case "addFinding":
                    r["findings"].append(op.finding.dump())
                case "removeFinding":
                    r["findings"] = [f for f in r["findings"] if f["id"] != op.finding_id]
                case "setAssumption":
                    existing = next((a for a in r["assumptions"] if a["id"] == op.assumption_id), None)
                    if existing is not None:
                        existing["status"] = op.status
                        if op.text:
                            existing["text"] = op.text
                    elif op.text:
                        r["assumptions"].append(
                            {"id": op.assumption_id, "text": op.text, "status": op.status}
                        )
                    else:
                        self.warnings.append(
                            f"setAssumption {op.assumption_id}: new assumption without text skipped"
                        )
                case "addSource":
                    if all(s["id"] != op.source.id for s in r["sources"]):
                        r["sources"].append(op.source.dump())
                case "setScenario":
                    r["scenario"] = op.scenario.dump()
                case "setThesis":
                    r["thesis"] = op.thesis
                case "setFitRequirements":
                    r["fitRequirements"] = [x.dump() for x in op.requirements]
                case "setScore" | "adjustScore":
                    pending.append(op.dump())
        r["version"] = new_version
        return pending


class SnapshotReader:
    """ReportReader (tools.registry protocol) over a frozen snapshot."""

    def __init__(self, snapshot: dict[str, Any]) -> None:
        self._snapshot = snapshot

    def read(self, idea_id: str) -> dict[str, Any]:
        return self._snapshot
