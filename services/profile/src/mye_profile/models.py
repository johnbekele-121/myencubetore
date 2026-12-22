"""Local payload models for the profile service (no contract schema exists yet; see the WP3 report).

Node, Edge and Graph shapes follow packages/contracts/schemas/graph.schema.json and are emitted as plain
dicts. These models cover the import pipeline: extraction output (validated) and request bodies.
"""

from __future__ import annotations

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

MAX_IMPORT_CHARS = 50_000
MAX_FACTS = 60
MAX_EDGES = 120
MAX_FACT_TEXT = 300
MAX_LABEL = 160

NodeType = Literal["Person", "Skill", "Domain", "Role", "Org", "Education", "Place", "Asset", "Finance",
                   "Constraint", "Goal", "Idea", "Preference", "Unknown"]
Tier = Literal["profile", "private", "style"]
Confidence = Literal["low", "med", "high"]
Metric = Literal["net_monthly", "expenses_monthly", "startup_budget", "reserve"]
Rel = Annotated[str, Field(pattern=r"^[A-Z_]{2,32}$")]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ExtractedFact(_Strict):
    """One fact the extraction model proposes. `ref` is local to the response and links edges."""

    ref: Annotated[str, Field(min_length=1, max_length=40)]
    text: Annotated[str, Field(min_length=2, max_length=MAX_FACT_TEXT)]
    nodeType: NodeType
    tier: Tier = "profile"
    confidence: Confidence = "med"
    level: Annotated[float, Field(ge=0, le=3)] | None = None
    value: float | None = None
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
