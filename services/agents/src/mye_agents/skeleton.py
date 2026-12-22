"""Report v1 skeleton: thesis = the raw idea, dimensions from dimensions.yaml at their prior score."""

from __future__ import annotations

import os
from functools import cache
from pathlib import Path
from typing import Any

import yaml
from mye_kit.contracts import Report

_DEFAULT = Path(__file__).resolve().parents[2] / "dimensions.yaml"


@cache
def _catalog(path: str) -> dict[str, Any]:
    return yaml.safe_load(Path(path).read_text())


def _load() -> dict[str, Any]:
    return _catalog(os.environ.get("MYE_DIMENSIONS") or str(_DEFAULT))


def build_skeleton(idea_id: str, raw_idea: str, scenario: dict[str, Any]) -> dict[str, Any]:
    thesis = raw_idea.strip()
    if len(thesis) < 10:
        raise ValueError("idea is too short: need at least 10 characters")
    cat = _load()
    prior = cat["priorScore"]
    dims = [
        {"key": d["key"], "label": d["label"], "weight": d["weight"], "score": prior, "owner": d["owner"]}
        for d in cat["dimensions"]
    ]
    report = Report.model_validate(
        {
            "ideaId": idea_id,
            "version": 1,
            "scenario": scenario,
            "thesis": thesis,
            "dimensions": dims,
            "findings": [],
            "assumptions": [],
            "sources": [],
            "gate": cat["gate"],
        }
    )
    return report.dump()
