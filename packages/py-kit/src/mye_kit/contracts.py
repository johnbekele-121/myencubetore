"""Pydantic models mirroring packages/contracts/schemas.

Hand-written until the contracts codegen emits Python (see packages/contracts).
tests/test_contracts.py validates dumped instances against the JSON Schemas so drift fails CI.
Dump with `model.dump()` to get schema-shaped camelCase JSON.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, SecretStr, field_validator, model_validator
from pydantic.alias_generators import to_camel

PersonaId = Literal[
    "intake", "market", "customer", "intel", "compliance", "tech", "bizdev", "cfo", "redteam", "founder", "ic"
]
PERSONA_IDS: tuple[str, ...] = PersonaId.__args__  # type: ignore[attr-defined]


def utcnow() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


class Model(BaseModel):
    model_config = ConfigDict(
        alias_generator=to_camel, populate_by_name=True, extra="forbid", hide_input_in_errors=True
    )

    def dump(self) -> dict[str, Any]:
        return self.model_dump(mode="json", by_alias=True, exclude_none=True)


# ---------- report ----------
class Scenario(Model):
    market: Annotated[str, Field(pattern=r"^[A-Z]{2}$")]
    funding: Literal["bootstrapped", "angel", "vc", "grant"]


EvidenceIds = Annotated[list[str], Field(max_length=12)]
ScoreRationale = Annotated[str, Field(min_length=3, max_length=600)]
ScoreWouldChange = Annotated[str, Field(min_length=3, max_length=240)]


def _unique_ids(v: list[str] | None) -> list[str] | None:
    if v is not None and len(set(v)) != len(v):
        raise ValueError("evidenceIds must be unique")
    return v


class Dimension(Model):
    key: Annotated[str, Field(pattern=r"^[a-z_]+$")]
    label: str
    weight: Annotated[float, Field(gt=0, le=3)]
    score: Annotated[float, Field(ge=0, le=10)]
    manual: bool = False
    owner: PersonaId
    assessed: bool | None = None
    rationale: Annotated[str, Field(max_length=600)] | None = None
    evidence_ids: EvidenceIds | None = None
    would_change: Annotated[str, Field(max_length=240)] | None = None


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


class FindingAnswer(Model):
    """Set only by services/api when it applies a founder-answer patch."""

    question_id: Annotated[str, Field(pattern=r"^[A-Za-z0-9_.:-]{1,64}$")]
    verdict: Literal["accepted", "partial"]


class Finding(Model):
    id: str
    persona: PersonaId
    text: Annotated[str, Field(min_length=3)]
    dimension: str | None = None
    grounding: Grounding
    markets: list[Annotated[str, Field(pattern=r"^[A-Z]{2}$")]] | None = None
    founder_input: bool = False
    answer: FindingAnswer | None = None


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


CapabilityId = Literal[
    "product_eng", "mobile", "cloud", "security", "design", "pm", "b2b_sales", "domain_food", "legal", "ops",
    "finance_ops", "ai", "data", "language_pl", "us_presence", "fundraising",
]


class IdeaRequirement(Model):
    """What an idea needs from its builder (report.schema.json#/$defs/IdeaRequirement)."""

    capability: CapabilityId
    level: Literal["working", "strong", "proven"]
    critical: bool
    reason: Annotated[str, Field(min_length=3, max_length=200)]


FitRequirements = Annotated[list[IdeaRequirement], Field(min_length=1, max_length=12)]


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
    scoring_model: Literal[2] | None = None  # absent = legacy flat model; the API sets 2 on version 1
    created_at: str = Field(default_factory=utcnow)
    fit_requirements: FitRequirements | None = None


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
    rationale: ScoreRationale | None = None
    evidence_ids: EvidenceIds | None = None
    would_change: ScoreWouldChange | None = None

    _unique = field_validator("evidence_ids")(_unique_ids)


class AdjustScore(Model):
    op: Literal["adjustScore"] = "adjustScore"
    dimension: str
    delta: Annotated[float, Field(ge=-2, le=2)]
    evidence: str | None = None  # deprecated free text; prefer evidence_ids
    rationale: ScoreRationale | None = None
    evidence_ids: EvidenceIds | None = None
    would_change: ScoreWouldChange | None = None

    _unique = field_validator("evidence_ids")(_unique_ids)


class SetScenario(Model):
    op: Literal["setScenario"] = "setScenario"
    scenario: Scenario


class AddSource(Model):
    op: Literal["addSource"] = "addSource"
    source: Source


class SetFitRequirements(Model):
    op: Literal["setFitRequirements"] = "setFitRequirements"
    requirements: FitRequirements


PatchOp = Annotated[
    AddFinding | RemoveFinding | SetAssumption | SetThesis | SetScore | AdjustScore | SetScenario | AddSource
    | SetFitRequirements,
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
            r"|profile|graph-node|coverage|btn|verdict|intake):[A-Za-z0-9_.-]+(:[A-Za-z0-9_.-]+)?$"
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


# ---------- profile facts and clarification questions ----------
FactNodeType = Literal[
    "Skill", "Domain", "Role", "Org", "Education", "Asset", "Finance", "Constraint", "Goal",
    "Idea", "Preference", "Unknown",
]
FactId = Annotated[str, Field(pattern=r"^[a-z0-9_]{2,48}$")]
ProfileQuestionId = Annotated[str, Field(pattern=r"^q_[a-f0-9]{8,32}$")]
ProfileDocumentId = Annotated[str, Field(pattern=r"^d_[a-f0-9]{8,32}$")]
ProfileQuestionKind = Literal["conflict", "duplicate", "ambiguous", "unclear-type", "missing-detail"]
ProfileQuestionStatus = Literal["open", "resolved", "dismissed"]


class FactProps(Model):
    value: Annotated[float, Field(ge=0, le=1_000_000_000)] | None = None
    metric: Literal["net_monthly", "expenses_monthly", "startup_budget", "reserve"] | None = None
    blocking: bool | None = None
    capabilities: Annotated[list[Annotated[str, Field(max_length=64)]], Field(max_length=3)] | None = None


class Fact(Model):
    id: FactId
    text: Annotated[str, Field(min_length=2, max_length=300)]
    node_type: FactNodeType
    tier: Tier
    confidence: Literal["low", "med", "high"]
    status: Literal["pending", "confirmed"]
    source: Annotated[str, Field(max_length=40)]
    level: Annotated[float, Field(ge=0, le=3)] | None = None
    props: FactProps | None = None
    open_question_ids: Annotated[list[ProfileQuestionId], Field(max_length=20)] | None = None

    @field_validator("open_question_ids")
    @classmethod
    def _unique_questions(cls, v: list[str] | None) -> list[str] | None:
        if v is not None and len(set(v)) != len(v):
            raise ValueError("openQuestionIds must be unique")
        return v


class ProfileQuestionOption(Model):
    value: Annotated[str, Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$")]
    label: Annotated[str, Field(min_length=1, max_length=120)]
    description: Annotated[str, Field(min_length=1, max_length=240)] | None = None


class ProfileQuestionAnswer(Model):
    selected: Annotated[
        list[Annotated[str, Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$")]],
        Field(min_length=1, max_length=1),
    ] | None = None
    text: Annotated[str, Field(min_length=1, max_length=1000)] | None = None

    @model_validator(mode="after")
    def _has_answer(self) -> ProfileQuestionAnswer:
        if self.selected is None and self.text is None:
            raise ValueError("at least one of selected, text is required")
        return self


class ProfileQuestion(Model):
    id: ProfileQuestionId
    kind: ProfileQuestionKind
    text: Annotated[str, Field(min_length=5, max_length=300)]
    fact_ids: Annotated[list[FactId], Field(min_length=1, max_length=6)]
    options: Annotated[list[ProfileQuestionOption], Field(max_length=5)]
    allow_other: bool
    status: ProfileQuestionStatus
    created_at: Annotated[str, Field(max_length=40)]
    document_id: ProfileDocumentId | None = None
    why: Annotated[str, Field(min_length=1, max_length=240)] | None = None
    answer: ProfileQuestionAnswer | None = None
    answered_at: Annotated[str, Field(max_length=40)] | None = None
    outcome: Annotated[str, Field(min_length=1, max_length=400)] | None = None

    @field_validator("fact_ids")
    @classmethod
    def _unique_facts(cls, v: list[str]) -> list[str]:
        if len(set(v)) != len(v):
            raise ValueError("factIds must be unique")
        return v


class ProfileQuestionList(Model):
    questions: list[ProfileQuestion]
    open: Annotated[int, Field(ge=0)]


class ProfileQuestionResult(Model):
    question: ProfileQuestion
    facts: list[Fact]
    removed: list[FactId]


# ---------- persona ----------
ToolName = Literal[
    "web_search", "fetch_source", "cite", "graph_query", "engine_score", "engine_unit_economics",
    "engine_coverage", "report_read", "propose_patch", "ask_founder",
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
    "score.overall", "score.assess", "score.applyPatch", "graph.coverage", "graph.founderFit",
    "graph.capabilities",
    "finance.plan", "finance.unitEconomics", "search.query", "sensitivity.filter",
]
ENGINE_OPS: tuple[str, ...] = EngineOp.__args__  # type: ignore[attr-defined]


Verdict = Literal["go", "conditional", "no-go", "needs-evidence", "incomplete"]
ConfidenceLevel = Literal["low", "medium", "high"]
Lens = Literal["bootstrapped", "angel", "vc", "grant"]
ReasonCode = Literal[
    "incomplete", "dealbreaker", "low-confidence", "below-no-go-floor", "core-low-confidence",
    "core-unassessed", "unconfirmed-low-score", "below-gate",
]
UnitEconomicsWarning = Literal[
    "negative_contribution", "ltv_below_cac", "ltv_below_3x_cac", "high_churn", "below_break_even",
]
Currency = Annotated[str, Field(pattern=r"^[A-Z]{3}$")]


class OverallOutput(Model):
    overall: float
    verdict: Verdict
    assessed: Annotated[int, Field(ge=0)]
    total: Annotated[int, Field(ge=0)]


class AssessInput(Model):
    report: Report


class EvidenceCounts(Model):
    cited_sources: Annotated[int, Field(ge=0)]
    graph_findings: Annotated[int, Field(ge=0)]
    estimates: Annotated[int, Field(ge=0)]
    accepted_answers: Annotated[int, Field(ge=0)]


class EvidenceDelta(Model):
    """Extra evidence that, on its own, reaches the next level."""

    cited_sources: Annotated[int, Field(ge=0)] | None = None
    graph_findings: Annotated[int, Field(ge=0)] | None = None
    accepted_answers: Annotated[int, Field(ge=0)] | None = None


class NextLevel(Model):
    level: Literal["medium", "high"]
    alternatives: Annotated[list[EvidenceDelta], Field(min_length=1)]


class DimensionAssessment(Model):
    key: str
    assessed: bool
    score: float
    band: Annotated[int, Field(ge=1, le=5)] | None = None
    weight_points: float
    weight_share: float
    core: bool
    confidence: ConfidenceLevel
    evidence: EvidenceCounts
    next_level: NextLevel | None = None


class Dealbreaker(Model):
    dimension: str
    score: float
    confidence: ConfidenceLevel


class Reason(Model):
    code: ReasonCode
    dimension: str | None = None


class Assessment(Model):
    """Output of score.assess; stored as VersionSummary.assessment."""

    model: Literal[1, 2]
    lens: Lens
    gate: float
    overall: float
    verdict: Verdict
    confidence: ConfidenceLevel
    assessed: int
    total: int
    dimensions: list[DimensionAssessment]
    dealbreakers: Annotated[list[Dealbreaker], Field(max_length=32)]
    reasons: Annotated[list[Reason], Field(max_length=32)]
    missing_evidence: Annotated[list[str], Field(max_length=32)]


class VersionSummary(Model):
    version: Annotated[int, Field(ge=1)]
    author: str
    reason: str
    overall: float
    verdict: Verdict | None = None
    confidence: ConfidenceLevel | None = None
    assessment: Assessment | None = None
    created_at: str


class UnitEconomicsInput(Model):
    currency: Currency
    unit_price: Annotated[float, Field(gt=0, le=1e12)]
    unit_variable_cost: Annotated[float, Field(ge=0, le=1e12)]
    customers: Annotated[int, Field(ge=0, le=1_000_000_000)]
    cac_per_customer: Annotated[float, Field(ge=0, le=1e12)]
    monthly_churn: Annotated[float, Field(gt=0, le=1)]
    fixed_costs_monthly: Annotated[float, Field(ge=0, le=1e12)]
    units_per_customer_monthly: Annotated[float, Field(gt=0, le=1e9)] | None = None
    upfront_capex: Annotated[float, Field(ge=0, le=1e12)] | None = None
    label: Annotated[str, Field(max_length=80)] | None = None


class UnitEconomicsOutput(Model):
    label: str | None = None
    currency: Currency
    contribution_per_unit: float
    contribution_margin_pct: float
    contribution_per_customer_monthly: float
    customer_lifetime_months: float
    ltv: float
    ltv_to_cac: float | None
    cac_payback_months: float | None
    break_even_customers: int | None
    monthly_profit_at_volume: float
    capex_payback_months: float | None
    warnings: list[UnitEconomicsWarning]

    def dump(self) -> dict[str, Any]:
        # Nullable result fields are required by the schema, so keep explicit nulls; only drop label.
        out = self.model_dump(mode="json", by_alias=True)
        if out.get("label") is None:
            out.pop("label", None)
        return out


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
RunErrorCode = Literal["budget", "provider", "timeout", "validation", "internal", "cancelled"]
RunErrorReason = Literal["no_finding"]  # optional `reason` of the run.error event


class RunStartRequest(Model):
    idea_id: Annotated[str, Field(pattern=r"^[a-z0-9-]{3,64}$")]
    raw: Annotated[str, Field(min_length=10, max_length=4000)]
    scenario: Scenario
    personas: Annotated[list[PersonaId], Field(min_length=1)] | None = None
    brief: IdeaBrief | None = None

    @field_validator("personas")
    @classmethod
    def _unique_personas(cls, v: list[str] | None) -> list[str] | None:
        if v is not None and len(set(v)) != len(v):
            raise ValueError("personas must be unique")
        return v


class RunCreateRequest(Model):
    idea_id: Annotated[str, Field(pattern=r"^[a-z0-9-]{3,64}$")]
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


# ---------- settings (browser <-> Node proxy <-> Python settings API) ----------
Protocol = Literal["anthropic", "openai"]
ToolMode = Literal["auto", "native", "json"]
SearchBackend = Literal["native", "brave", "tavily", "off"]
SettingSource = Literal["saved", "env", "default"]
ProviderId = Annotated[str, Field(pattern=r"^[a-z0-9-]{2,32}$")]
HeaderName = Annotated[str, Field(pattern=r"^[A-Za-z0-9-]{1,64}$")]
WriteKey = Annotated[SecretStr, Field(min_length=8, max_length=512)]


class ModelInfo(Model):
    id: Annotated[str, Field(min_length=1, max_length=200)]
    label: Annotated[str, Field(max_length=200)] | None = None
    tools: Literal["native", "json", "unknown"]
    streaming: bool
    price_in: Annotated[float, Field(ge=0)] | None = None
    price_out: Annotated[float, Field(ge=0)] | None = None


class ProviderStatus(Model):
    ok: bool
    checked_at: str
    error: Annotated[str, Field(max_length=300)] | None = None


BASE_URL_PATTERN = r"^(https://[^\s/?#@]+([/?#][^\s]*)?|http://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]{1,5})?([/?#][^\s]*)?)$"


class Provider(Model):
    """Read model: no key field. Header names only."""

    id: ProviderId
    name: Annotated[str, Field(min_length=1, max_length=80)]
    protocol: Protocol
    base_url: Annotated[str, Field(max_length=300, pattern=BASE_URL_PATTERN)]
    has_key: bool
    key_last4: Annotated[str, Field(min_length=1, max_length=4)] | None = None
    headers: Annotated[list[HeaderName], Field(max_length=10)] | None = None
    models: Annotated[list[ModelInfo], Field(max_length=500)]
    tool_mode: ToolMode
    status: ProviderStatus | None = None
    origin: Literal["saved", "env"] | None = None


class TierRef(Model):
    provider_id: ProviderId
    model: Annotated[str, Field(min_length=1, max_length=200)]


class TierRoute(Model):
    provider_id: ProviderId
    model: Annotated[str, Field(min_length=1, max_length=200)]
    fallbacks: Annotated[list[TierRef], Field(max_length=3)]


class TierMap(Model):
    fast: TierRoute
    standard: TierRoute
    deep: TierRoute


class Limits(Model):
    max_concurrency: Annotated[int, Field(ge=1, le=20)] = 5
    daily_token_budget: Annotated[int, Field(ge=0)] = 0
    max_runs: Annotated[int, Field(ge=1, le=5)] = 2


class Search(Model):
    backend: SearchBackend
    has_key: bool
    key_last4: Annotated[str, Field(min_length=1, max_length=4)] | None = None


class SettingsSource(Model):
    providers: SettingSource
    tiers: SettingSource
    limits: SettingSource
    search: SettingSource


class Settings(Model):
    providers: Annotated[list[Provider], Field(max_length=10)]
    tiers: TierMap
    limits: Limits
    search: Search
    source: SettingsSource


class _WriteWithKey(Model):
    """Write models hold apiKey as SecretStr. dump() omits it unless reveal_key=True."""

    api_key: WriteKey | None = None

    def dump(self, reveal_key: bool = False) -> dict[str, Any]:  # type: ignore[override]
        out = self.model_dump(mode="json", by_alias=True, exclude_none=True, exclude={"api_key"})
        if reveal_key and self.api_key is not None:
            out["apiKey"] = self.api_key.get_secret_value()
        return out

    def reveal_key(self) -> str | None:
        return self.api_key.get_secret_value() if self.api_key is not None else None


class ProviderWrite(_WriteWithKey):
    id: ProviderId
    name: Annotated[str, Field(min_length=1, max_length=80)]
    protocol: Protocol
    base_url: Annotated[
        str,
        Field(
            max_length=300,
            pattern=BASE_URL_PATTERN,
        ),
    ]
    headers: (
        Annotated[dict[HeaderName, Annotated[SecretStr, Field(max_length=2048)]], Field(max_length=10)] | None
    ) = None
    models: Annotated[list[ModelInfo], Field(max_length=500)] | None = None
    tool_mode: ToolMode | None = None

    @field_validator("headers")
    @classmethod
    def _printable_header_values(cls, v: dict[str, SecretStr] | None) -> dict[str, SecretStr] | None:
        if v is None:
            return v
        lowered = [k.lower() for k in v]
        if len(set(lowered)) != len(lowered):
            raise ValueError("duplicate header names (case-insensitive)")
        for value in v.values():
            raw = value.get_secret_value()
            if not raw or any(not (0x20 <= ord(ch) <= 0x7E) for ch in raw):
                raise ValueError("header values must be non-empty printable ASCII")
        return v

    def dump(self, reveal_key: bool = False) -> dict[str, Any]:  # type: ignore[override]
        out = super().dump(reveal_key)
        out.pop("headers", None)
        if self.headers is not None:
            out["headers"] = {
                k: (v.get_secret_value() if reveal_key else "**********") for k, v in self.headers.items()
            }
        return out


class SearchWrite(_WriteWithKey):
    backend: SearchBackend


TierMapWrite = TierMap
LimitsWrite = Limits


class ProviderTestError(Model):
    code: Literal["auth", "network", "timeout", "protocol", "not_found", "unknown"]
    message: Annotated[str, Field(max_length=300)]


class ProviderTestResult(Model):
    ok: bool
    models: Annotated[list[ModelInfo], Field(max_length=500)]
    latency_ms: Annotated[int, Field(ge=0)]
    error: ProviderTestError | None = None


# ---------- ideas (Node -> Python /internal/ideas/digest; PATCH /v1/ideas/:id) ----------
IdeaTitle = Annotated[str, Field(min_length=3, max_length=80)]
IdeaSummary = Annotated[str, Field(min_length=10, max_length=280)]


class IdeaDigestRequest(Model):
    raw: Annotated[str, Field(min_length=10, max_length=4000)]


class IdeaDigest(Model):
    title: IdeaTitle
    summary: IdeaSummary


class IdeaUpdate(Model):
    title: IdeaTitle | None = None
    summary: IdeaSummary | None = None
    scenario: PartialScenario | None = None

    @model_validator(mode="after")
    def _non_empty(self) -> IdeaUpdate:
        if self.title is None and self.summary is None and self.scenario is None:
            raise ValueError("at least one of title, summary, scenario is required")
        return self


# ---------- idea intake (web -> Node; Node -> Python /internal/ideas/intake) ----------
BriefField = Literal[
    "problem", "customer", "payer", "solution", "revenueModel", "stage", "traction",
    "differentiation", "whyNow"
]
IntakeField = Literal[
    "idea", "market", "funding",
    "problem", "customer", "payer", "solution", "revenueModel", "stage", "traction",
    "differentiation", "whyNow",
]
IntakeStatus = Literal["ask", "ready", "unclear"]
BriefText = Annotated[str, Field(min_length=1, max_length=400)]
IdeaId = Annotated[str, Field(pattern=r"^[a-z0-9-]{3,64}$")]
QuestionId = Annotated[str, Field(pattern=r"^q[0-9]{1,2}$")]
IntakeNote = Annotated[str, Field(min_length=1, max_length=300)]


class IdeaBrief(Model):
    """Absent field = not filled yet; the literal "unknown" = the founder does not know yet."""

    problem: BriefText | None = None
    customer: BriefText | None = None
    payer: BriefText | None = None
    solution: BriefText | None = None
    revenue_model: BriefText | None = None
    stage: BriefText | None = None
    traction: BriefText | None = None
    differentiation: BriefText | None = None
    why_now: BriefText | None = None


class PartialScenario(Model):
    market: Annotated[str, Field(pattern=r"^[A-Z]{2}$")] | None = None
    funding: Literal["bootstrapped", "angel", "vc", "grant"] | None = None


class IntakeOption(Model):
    value: Annotated[str, Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$")]
    label: Annotated[str, Field(min_length=1, max_length=80)]
    description: Annotated[str, Field(min_length=1, max_length=200)] | None = None


class IntakeQuestion(Model):
    id: QuestionId
    field: IntakeField
    text: Annotated[str, Field(min_length=5, max_length=300)]
    kind: Literal["single", "multi", "text", "country"]
    options: Annotated[list[IntakeOption], Field(max_length=6)]
    allow_other: bool
    why: Annotated[str, Field(min_length=1, max_length=200)] | None = None


class IntakeAnswer(Model):
    question_id: QuestionId
    selected: Annotated[list[str], Field(min_length=1, max_length=6)] | None = None
    text: Annotated[str, Field(min_length=1, max_length=1000)] | None = None

    @model_validator(mode="after")
    def _has_answer(self) -> IntakeAnswer:
        if self.selected is None and self.text is None:
            raise ValueError("at least one of selected, text is required")
        if self.selected is not None and len(set(self.selected)) != len(self.selected):
            raise ValueError("selected must be unique")
        return self


class IntakeExchange(Model):
    question: IntakeQuestion
    answer: IntakeAnswer | None = None


def _unique(v: list[str]) -> list[str]:
    if len(set(v)) != len(v):
        raise ValueError("items must be unique")
    return v


class IntakeTurnRequest(Model):
    raw: Annotated[str, Field(min_length=10, max_length=4000)]
    scenario: PartialScenario
    brief: IdeaBrief
    exchanges: Annotated[list[IntakeExchange], Field(max_length=16)]
    finish: bool | None = None


class IntakeTurnResponse(Model):
    status: IntakeStatus
    questions: Annotated[list[IntakeQuestion], Field(max_length=3)]
    brief: IdeaBrief
    scenario: PartialScenario
    missing: list[IntakeField]
    note: IntakeNote | None = None

    _u = field_validator("missing")(_unique)


class IntakeAnswerRequest(Model):
    answers: Annotated[list[IntakeAnswer], Field(max_length=16)] | None = None
    finish: bool | None = None
    restart: bool | None = None


class IntakeState(Model):
    idea_id: IdeaId
    status: Literal["none", "ask", "unclear", "ready"]
    brief: IdeaBrief
    scenario: PartialScenario
    missing: list[IntakeField]
    exchanges: Annotated[list[IntakeExchange], Field(max_length=19)]
    asked: Annotated[int, Field(ge=0)]
    max_questions: Annotated[int, Field(ge=1)]
    note: IntakeNote | None = None

    _u = field_validator("missing")(_unique)


class IdeaCreate(Model):
    raw: Annotated[str, Field(min_length=10, max_length=4000)] | None = None
    id: IdeaId | None = None
    copy_of: IdeaId | None = None

    @model_validator(mode="after")
    def _raw_or_copy(self) -> IdeaCreate:
        if self.raw is None and self.copy_of is None:
            raise ValueError("raw or copyOf is required")
        return self


class Idea(Model):
    id: str
    user_id: str
    raw: str
    stage: Literal["dd", "prototype", "plan", "launch"]
    current_version: Annotated[int, Field(ge=0)]
    created_at: str
    title: IdeaTitle | None = None
    summary: IdeaSummary | None = None
    intake_status: IntakeStatus | None = None
    brief: IdeaBrief | None = None
    scenario: PartialScenario | None = None


# ---------- founder Q&A re-score (qa.schema.json) ----------
QaId = Annotated[str, Field(pattern=r"^[A-Za-z0-9_.:-]{1,64}$")]
DimensionKey = Annotated[str, Field(pattern=r"^[a-z_]+$")]
RescoreStatus = Literal["running", "done", "unchanged", "failed", "skipped"]
RescoreSkipReason = Literal["legacy-report", "unassessed", "manual-score"]
RescoreFailReason = Literal[
    "busy", "provider", "timeout", "interrupted", "cancelled", "budget", "validation", "internal",
    "rejected", "no_finding",
]
RescoreRefusalCode = Literal[
    "answering", "not_accepted", "running", "not_failed", "attempts", "no_dimension", "unassessed",
    "no_finding",
]


class Rescore(Model):
    status: RescoreStatus
    dimension_key: DimensionKey
    run_id: str | None = None
    attempts: Annotated[int, Field(ge=0, le=3)]
    from_version: Annotated[int, Field(ge=1)] | None = None
    to_version: Annotated[int, Field(ge=1)] | None = None
    score_before: float | None = None
    score_after: float | None = None
    skip_reason: RescoreSkipReason | None = None
    fail_reason: RescoreFailReason | None = None
    note: Annotated[str, Field(max_length=200)] | None = None  # with fail_reason "rejected": the detail


class RescoreAnswer(Model):
    question_id: QaId
    question: Annotated[str, Field(max_length=600)]
    answer: Annotated[str, Field(max_length=4000)]
    verdict: Literal["accepted", "partial"]
    finding_ids: list[str]


class RescoreRequest(Model):
    """Node to Python POST /internal/answers/rescore."""

    idea_id: IdeaId
    run_id: Annotated[str, Field(pattern=r"^rescore-[0-9a-f]{12}$")]
    persona: PersonaId  # the persona that owns dimension_key
    dimension_key: DimensionKey
    answers: Annotated[list[RescoreAnswer], Field(min_length=1, max_length=5)]


class RescoreAccepted(Model):
    run_id: str


RunStartRequest.model_rebuild()
IdeaUpdate.model_rebuild()
