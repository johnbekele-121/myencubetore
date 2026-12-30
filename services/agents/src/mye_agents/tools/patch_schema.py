"""Model-facing `ops` item schema for propose_patch, built from the contract schemas at import time.

Fully inlined (no $ref/$id/$schema) because some providers reject them. Relaxed for ergonomics:
addFinding.finding needs neither `id` nor `persona` (the tool fills them) and hides `founderInput`.
"""

from __future__ import annotations

import copy
import json
from typing import Any

from mye_kit.schemas import load_schema

_DESCRIPTIONS = {
    "addFinding": "add one finding; grounding is exactly one of cited{sourceIds}, graph{nodeIds}, "
                  "estimate{method}",
    "removeFinding": "remove a finding you wrote, by id",
    "setAssumption": "set an assumption's status; text only creates/renames (intake only)",
    "setThesis": "set the one-sentence thesis (intake only)",
    "setScore": "set a dimension you own: integer score 1-10 against the rubric, with rationale (at least 20 "
                "characters, rubric criteria), evidenceIds (ids of your findings on this dimension, "
                "1-12) and wouldChange",
    "adjustScore": "nudge a dimension you own by a non-zero integer delta (-2..2); same rationale and "
                   "evidenceIds rules as setScore",
    "setScenario": "not available to personas",
}


# addSource: only `cite` registers sources. setFitRequirements: no persona is asked for it yet.
_HIDDEN_OPS = ("addSource", "setFitRequirements")


def _resolve(ref: str, docs: dict[str, Any], current: str) -> tuple[Any, str]:
    doc_name, _, pointer = ref.partition("#")
    name = doc_name.removesuffix(".schema.json") if doc_name else current
    node: Any = docs.setdefault(name, load_schema(name))
    for part in [p for p in pointer.split("/") if p]:
        node = node[part]
    return node, name


def _inline(node: Any, docs: dict[str, Any], current: str) -> Any:
    if isinstance(node, list):
        return [_inline(n, docs, current) for n in node]
    if not isinstance(node, dict):
        return node
    if "$ref" in node:
        target, name = _resolve(node["$ref"], docs, current)
        merged = _inline(copy.deepcopy(target), docs, name)
        extra = {k: _inline(v, docs, current) for k, v in node.items() if k != "$ref"}
        return {**merged, **extra}
    return {k: _inline(v, docs, current) for k, v in node.items() if k not in ("$id", "$schema")}


def build_ops_item_schema() -> dict[str, Any]:
    docs: dict[str, Any] = {}
    ops = _inline(copy.deepcopy(load_schema("patch")["$defs"]["Op"]["oneOf"]), docs, "patch")
    ops = [v for v in ops if v["properties"]["op"]["const"] not in _HIDDEN_OPS]
    for variant in ops:
        name = variant["properties"]["op"]["const"]
        if name in _DESCRIPTIONS:
            variant["description"] = _DESCRIPTIONS[name]
        if name == "addFinding":
            finding = variant["properties"]["finding"]
            finding["required"] = [r for r in finding["required"] if r not in ("id", "persona")]
            finding["properties"].pop("founderInput", None)
            finding["properties"]["id"] = {
                "type": "string",
                "description": "starts with your finding prefix (see your instructions), then a "
                               "slug; give one to every finding you cite as score evidence, otherwise "
                               "assigned for you"}
            finding["properties"]["persona"] = {"type": "string", "description": "optional; set for you"}
        variant["properties"]["op"] = {"const": name}
    return {"oneOf": ops}


OPS_ITEM_SCHEMA = build_ops_item_schema()
OPS_SCHEMA_BYTES = len(json.dumps(OPS_ITEM_SCHEMA, separators=(",", ":")))

EXAMPLE_HINT = (
    'Example ops: {"op":"addFinding","finding":{"id":"f-market-canteens","text":"...","dimension":"market",'
    '"grounding":{"kind":"estimate","method":"..."}}} then {"op":"setScore","dimension":"market","score":6,'
    '"rationale":"...","evidenceIds":["f-market-canteens"],"wouldChange":"..."}'
)
SCORE_HINT = (
    "Score ops need an integer score, a rationale of at least 20 characters naming rubric criteria, and "
    "evidenceIds of your own findings on that dimension; give those findings explicit ids that start "
    "with your finding prefix"
)
