"""Scoring rubrics: one JSON file per dimension in packages/contracts/rubrics (rubric.schema.json).

Lookup order: $MYE_RUBRICS_DIR, then walk up from this file to the repo root. Loaded once per directory.
Packaged or relocated installs must copy the rubrics directory and set MYE_RUBRICS_DIR.
"""

from __future__ import annotations

import json
import os
from functools import cache
from pathlib import Path
from typing import Any

from . import schemas


class RubricError(ValueError):
    pass


def rubrics_dir() -> Path:
    env = os.environ.get("MYE_RUBRICS_DIR")
    if env:
        return Path(env)
    for parent in Path(__file__).resolve().parents:
        candidate = parent / "packages" / "contracts" / "rubrics"
        if candidate.is_dir():
            return candidate
    raise FileNotFoundError("packages/contracts/rubrics not found; set MYE_RUBRICS_DIR")


@cache
def _load_dir(path: str) -> dict[str, dict[str, Any]]:
    root = Path(path)
    if not root.is_dir():
        raise RubricError(f"rubrics directory {root} does not exist")
    out: dict[str, dict[str, Any]] = {}
    for file in sorted(root.glob("*.json")):
        try:
            doc = json.loads(file.read_text())
        except ValueError as e:
            raise RubricError(f"{file.name}: invalid JSON: {e}") from None
        if errs := schemas.errors("rubric", doc):
            raise RubricError(f"{file.name}: " + "; ".join(errs[:5]))
        if doc["key"] != file.stem:
            raise RubricError(f"{file.name}: key {doc['key']!r} must match the file name")
        ranges = [tuple(b["range"]) for b in doc["bands"]]
        if ranges != [(1, 2), (3, 4), (5, 6), (7, 8), (9, 10)]:
            raise RubricError(f"{file.name}: bands must be [1,2] [3,4] [5,6] [7,8] [9,10] in order")
        out[doc["key"]] = doc
    return out


def load_all() -> dict[str, dict[str, Any]]:
    """Every rubric by dimension key (cached per directory; treat as read-only)."""
    return _load_dir(str(rubrics_dir()))


def get(key: str) -> dict[str, Any]:
    try:
        return load_all()[key]
    except KeyError:
        raise RubricError(f"no rubric for dimension {key!r} in {rubrics_dir()}") from None


def render(key: str) -> str:
    """The rubric as prompt text: measures, then each band with its criteria, then the evidence hints."""
    r = get(key)
    lines = [f"### {r['label']} (`{r['key']}`)", f"Measures: {r['measures']}", ""]
    for band in r["bands"]:
        lo, hi = band["range"]
        lines.append(f"{lo}-{hi} {band['name']}: {band['summary']}")
        lines += [f"- {c}" for c in band["criteria"]]
    lines += ["", "Evidence that normally supports this dimension, for `wouldChange` only:"]
    lines += [f"- {h}" for h in r["evidenceHints"]]
    return "\n".join(lines)
