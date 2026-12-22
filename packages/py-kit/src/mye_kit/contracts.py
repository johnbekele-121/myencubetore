"""Pydantic models mirroring packages/contracts/schemas.

Hand-written until the contracts codegen emits Python (see packages/contracts).
tests/test_contracts.py validates dumped instances against the JSON Schemas so drift fails CI.
Dump with `model.dump()` to get schema-shaped camelCase JSON.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator
from pydantic.alias_generators import to_camel

PersonaId = Literal[
    "intake", "market", "customer", "intel", "compliance", "tech", "bizdev", "cfo", "redteam", "founder", "ic"
]
PERSONA_IDS: tuple[str, ...] = PersonaId.__args__  # type: ignore[attr-defined]


def utcnow() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


class Model(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")

    def dump(self) -> dict[str, Any]:
        return self.model_dump(mode="json", by_alias=True, exclude_none=True)


# ---------- report ----------
class Scenario(Model):
    market: Annotated[str, Field(pattern=r"^[A-Z]{2}$")]
    funding: Literal["bootstrapped", "angel", "vc", "grant"]


class Dimension(Model):
    key: Annotated[str, Field(pattern=r"^[a-z_]+$")]
    label: str
    weight: Annotated[float, Field(gt=0, le=3)]
    score: Annotated[float, Field(ge=0, le=10)]
    manual: bool = False
    owner: PersonaId


class CitedGrounding(Model):
    kind: Literal["cited"] = "cited"
    source_ids: Annotated[list[Annotated[int, Field(ge=1)]], Field(min_length=1)]


class GraphGrounding(Model):
    kind: Literal["graph"] = "graph"
    node_ids: Annotated[list[str], Field(min_length=1)]


class EstimateGrounding(Model):
    kind: Literal["estimate"] = "estimate"
    method: Annotated[str, Field(min_length=3)]


Grounding = Annotated[CitedGrounding | GraphGrounding | EstimateGrounding, Field(discriminator="kind")]


class Finding(Model):
    id: str
    persona: PersonaId
    text: Annotated[str, Field(min_length=3)]
    dimension: str | None = None
    grounding: Grounding
    markets: list[Annotated[str, Field(pattern=r"^[A-Z]{2}$")]] | None = None
    founder_input: bool = False


class Assumption(Model):
    id: Annotated[str, Field(pattern=r"^A[0-9]{1,2}$")]
    text: str
    status: Literal["open", "pass", "fail"]
    tested_by: list[PersonaId] | None = None


SourceKind = Literal[
    "statute", "regulation", "case-law", "government-data", "industry-data", "research", "company",
    "pricing", "docs",
]


class Source(Model):
    id: Annotated[int, Field(ge=1)]
    title: str
    publisher: str
    kind: SourceKind
    url: str
    quote: str | None = None
    retrieved_at: str | None = None
    cache_key: str | None = None


class Report(Model):
    idea_id: Annotated[str, Field(pattern=r"^[a-z0-9-]{3,64}$")]
    version: Annotated[int, Field(ge=1)]
    scenario: Scenario
    thesis: Annotated[str, Field(min_length=10)]
    dimensions: list[Dimension]
    findings: list[Finding]
    assumptions: list[Assumption]
    sources: list[Source]
    gate: Annotated[float, Field(ge=0, le=10)] = 6.5
    created_at: str = Field(default_factory=utcnow)


# ---------- patch ----------
class PatchAuthor(Model):
    kind: Literal["persona", "founder", "system"]
    id: str
    run_id: str | None = None


class AddFinding(Model):
    op: Literal["addFinding"] = "addFinding"
    finding: Finding


class RemoveFinding(Model):
    op: Literal["removeFinding"] = "removeFinding"
    finding_id: str


class SetAssumption(Model):
    op: Literal["setAssumption"] = "setAssumption"
    assumption_id: Annotated[str, Field(pattern=r"^A[0-9]{1,2}$")]
    status: Literal["open", "pass", "fail"]
    text: Annotated[str, Field(min_length=3)] | None = None


class SetThesis(Model):
    op: Literal["setThesis"] = "setThesis"
    thesis: Annotated[str, Field(min_length=10)]


class SetScore(Model):
    op: Literal["setScore"] = "setScore"
    dimension: str
    score: Annotated[float, Field(ge=0, le=10)]
    manual: bool = False


class AdjustScore(Model):
    op: Literal["adjustScore"] = "adjustScore"
    dimension: str
    delta: Annotated[float, Field(ge=-2, le=2)]
    evidence: str


class SetScenario(Model):
    op: Literal["setScenario"] = "setScenario"
    scenario: Scenario


class AddSource(Model):
    op: Literal["addSource"] = "addSource"
    source: Source


PatchOp = Annotated[
    AddFinding | RemoveFinding | SetAssumption | SetThesis | SetScore | AdjustScore | SetScenario | AddSource,
    Field(discriminator="op"),
]


class ReportPatch(Model):
    idea_id: str
    base_version: Annotated[int, Field(ge=1)]
    author: PatchAuthor
    reason: Annotated[str, Field(min_length=3)]
    ops: Annotated[list[PatchOp], Field(min_length=1, max_length=50)]


# ---------- ui action ----------
class UiAction(Model):
    step: Annotated[int, Field(ge=0)]
    kind: Literal["navigate", "click", "type", "focus", "select"]
    anchor: Annotated[
        str,
        Field(
            pattern=r"^(stage|tab|persona|dim|kpi|finding|flag|assumption|qa|qa-input|qa-submit|source|alt|scn|feat"
            r"|profile|graph-node|coverage|btn|verdict):[A-Za-z0-9_.-]+(:[A-Za-z0-9_.-]+)?$"
        ),
    ]
    label: Annotated[str, Field(max_length=120)]
    text: Annotated[str, Field(max_length=4000)] | None = None
    value: str | None = None
    requires_confirm: bool = False


# ---------- builder graph ----------
NodeType = Literal[
    "Person", "Skill", "Domain", "Role", "Org", "Education", "Place", "Asset", "Finance",
    "Constraint", "Goal",
    "Idea", "Preference", "Unknown",
]
Tier = Literal["profile", "private", "style"]


class Node(Model):
    id: Annotated[str, Field(pattern=r"^[a-z0-9_]{2,48}$")]
    type: NodeType
    label: Annotated[str, Field(max_length=160)]
    props: dict[str, str | int | float | bool] = Field(default_factory=dict)
    level: Annotated[float, Field(ge=0, le=3)] | None = None
    tier: Tier = "profile"
    conf: Literal["none", "low", "medium", "high"] = "medium"
    status: Literal["imported", "confirmed", "resolved"] = "imported"
    src: str


class Edge(Model):
    s: str
    rel: Annotated[str, Field(pattern=r"^[A-Z_]{2,32}$")]
    t: str


class BuilderGraph(Model):
    user_id: str
    version: Annotated[int, Field(ge=1)] = 1
    nodes: list[Node] = Field(default_factory=list)
    edges: list[Edge] = Field(default_factory=list)


# ---------- persona ----------
ToolName = Literal[
    "web_search", "fetch_source", "cite", "graph_query", "engine_score", "engine_finance", "engine_coverage",
    "report_read", "propose_patch", "ask_founder",
]


class PersonaSpec(Model):
    id: PersonaId
    name: str
    initials: Annotated[str, Field(pattern=r"^[A-Z]{2}$")]
    color: Annotated[str, Field(pattern=r"^#[0-9A-Fa-f]{6}$")] | None = None
    wave: Annotated[int, Field(ge=0, le=4)]
    tier: Literal["fast", "standard", "deep"]
    mandate: Annotated[str, Field(max_length=240)]
    owns: list[str]
    reads: list[str] = Field(default_factory=list)
    tools: list[ToolName]
    output: Literal["dossier", "questions", "verdict", "answer"]
    max_tool_calls: Annotated[int, Field(ge=1, le=40)] = 12
    evals: str | None = None


# ---------- engine ----------
EngineOp = Literal[
    "score.overall", "score.applyPatch", "graph.coverage", "graph.founderFit", "finance.plan", "search.query",
    "sensitivity.filter",
]
ENGINE_OPS: tuple[str, ...] = EngineOp.__args__  # type: ignore[attr-defined]


class Requirement(Model):
    capability: str
    need: Annotated[float, Field(ge=0, le=3)]
    critical: bool
    phase: str | None = None


class CoverageRow(Model):
    capability: str
    need: float
    have: float
    status: Literal["covered", "partial", "gap", "unknown"]
    via: list[str]
    plan: Literal["you", "learn", "outsource", "advisor", "partner", "confirm"] | None = None


# ---------- run events ----------
EventType = Literal[
    "run.started", "agent.started", "agent.done", "tool.call", "tool.result", "text.delta", "ui.action",
    "report.patch.proposed", "report.version.created", "run.done", "run.error",
]
EVENT_TYPES: tuple[str, ...] = EventType.__args__  # type: ignore[attr-defined]


# ---------- runs (Node <-> Python localhost HTTP) ----------
RunErrorCode = Literal["budget", "provider", "timeout", "validation", "internal"]


class RunStartRequest(Model):
    idea_id: Annotated[str, Field(pattern=r"^[a-z0-9-]{3,64}$")]
    raw: Annotated[str, Field(min_length=10, max_length=4000)]
    scenario: Scenario
    personas: Annotated[list[PersonaId], Field(min_length=1)] | None = None

    @field_validator("personas")
    @classmethod
    def _unique_personas(cls, v: list[str] | None) -> list[str] | None:
        if v is not None and len(set(v)) != len(v):
            raise ValueError("personas must be unique")
        return v


class RunStartResponse(Model):
    run_id: str
    idea_id: str


class RejectedPatch(Model):
    persona: PersonaId
    error: Annotated[str, Field(max_length=500)]


class RunError(Model):
    code: RunErrorCode
    message: Annotated[str, Field(max_length=500)]


class RunStatus(Model):
    run_id: str
    idea_id: str
    state: Literal["queued", "running", "done", "error"]
    started_at: str
    ended_at: str | None = None
    version: Annotated[int, Field(ge=1)] | None = None
    failed: list[str] | None = None
    rejected: list[RejectedPatch] | None = None
    tokens_in: int | None = None
    tokens_out: int | None = None
    cost_usd: float | None = None
    cost_known: bool | None = None
    error: RunError | None = None


class InternalEventBatch(Model):
    events: Annotated[list[dict[str, Any]], Field(min_length=1, max_length=500)]
