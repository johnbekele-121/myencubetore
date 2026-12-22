# ruff: noqa: E501
"""Local payload models for the profile service (wire shapes: packages/contracts/schemas/profile.schema.json; services/profile/tests/test_contract.py checks real responses against it).

Node, Edge and Graph shapes follow packages/contracts/schemas/graph.schema.json and are emitted as plain
dicts. These models cover the import pipeline: extraction output (validated) and request bodies.
"""

from __future__ import annotations

import re
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

MAX_IMPORT_CHARS = 50_000
MAX_FACTS = 60
MAX_EDGES = 120
MAX_FACT_TEXT = 300
MAX_LABEL = 160

# What extraction may produce. Person and Place are never extracted. Tier is derived from the type, never chosen.
NodeType = Literal["Skill", "Domain", "Role", "Org", "Education", "Asset", "Finance", "Constraint", "Goal",
                   "Idea", "Preference", "Unknown"]
Tier = Literal["profile", "private", "style"]
Confidence = Literal["low", "med", "high"]
Metric = Literal["net_monthly", "expenses_monthly", "startup_budget", "reserve"]
Rel = Literal["HAS_SKILL", "WORKED_AT", "WORKED_IN", "BUILT", "KNOWS_DOMAIN", "HAS_ASSET", "TARGETS",
              "CONSTRAINED_BY", "PREFERS", "STUDIED_AT", "AVAILABLE"]
Number = Annotated[float, Field(allow_inf_nan=False, ge=0, le=1e9)]

TIER_OF: dict[str, Tier] = {"Finance": "private", "Preference": "style"}  # every other type is profile


def tier_for(node_type: str) -> Tier:
    return TIER_OF.get(node_type, "profile")


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ExtractedFact(_Strict):
    """One fact the extraction model proposes. `ref` is local to the response and links edges."""

    ref: Annotated[str, Field(min_length=1, max_length=40)]
    text: Annotated[str, Field(min_length=2, max_length=MAX_FACT_TEXT)]
    nodeType: NodeType
    tier: Tier | None = None  # accepted from the model and ignored: see tier_for
    confidence: Confidence = "med"
    level: Annotated[float, Field(allow_inf_nan=False, ge=0, le=3)] | None = None
    value: Number | None = None
    metric: Metric | None = None
    blocking: bool | None = None
    capabilities: Annotated[list[str], Field(max_length=3)] = []  # ontology ids, validated in extract


class ExtractedEdge(_Strict):
    s: Annotated[str, Field(max_length=40)]
    rel: Rel
    t: Annotated[str, Field(max_length=40)]


class Extraction(_Strict):
    facts: Annotated[list[ExtractedFact], Field(max_length=MAX_FACTS)]
    edges: Annotated[list[ExtractedEdge], Field(max_length=MAX_EDGES)] = []


class ImportRequest(_Strict):
    text: Annotated[str, Field(min_length=1, max_length=MAX_IMPORT_CHARS)]
    source: Annotated[str, Field(min_length=1, max_length=60)] = "paste"


class MergeRequest(_Strict):
    ids: Annotated[list[str], Field(min_length=2, max_length=20)]
    text: Annotated[str, Field(min_length=2, max_length=MAX_FACT_TEXT)]


_YEAR = re.compile(r"\b(?:19|20)\d{2}\b")
_AMOUNT = re.compile(r"\d{3,}|[$€£¥]|\b(?:pln|usd|eur|gbp|zl|zł|dollars?|euros?|pounds?|salary|salaries|income|"
                     r"paycheck|payslip|wage|net worth|savings|per month|monthly)\b|\d\s?k\b", re.I)


def has_amount(text: str) -> bool:
    """Money or large numbers: such facts may only live in the private tier."""
    return bool(_AMOUNT.search(_YEAR.sub("", text)))


def normalize_fact(f: ExtractedFact) -> ExtractedFact:
    """Server-side tier and field rules; whatever the model chose for them is ignored."""
    tier = tier_for(f.nodeType)
    return f.model_copy(update={
        "tier": tier,
        "level": f.level if f.nodeType == "Skill" else None,
        "value": f.value if f.nodeType == "Finance" else None,
        "metric": f.metric if f.nodeType == "Finance" else None,
        "blocking": f.blocking if f.nodeType == "Constraint" else None,
        "capabilities": f.capabilities if tier == "profile" else [],
    })
