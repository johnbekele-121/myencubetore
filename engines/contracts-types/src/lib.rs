//! Serde types mirroring `packages/contracts/schemas/*.schema.json`.
//!
//! Hand-written (see README): keep field names and enums in lockstep with the
//! schemas. Every struct whose schema sets `additionalProperties: false` uses
//! `deny_unknown_fields`, so drift shows up as a failing round-trip test.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

fn default_gate() -> f64 {
    6.5
}

/// Persona ids (`report.schema.json#/$defs/PersonaId`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PersonaId {
    Intake,
    Market,
    Customer,
    Intel,
    Compliance,
    Tech,
    Bizdev,
    Cfo,
    Redteam,
    Founder,
    Ic,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Funding {
    Bootstrapped,
    Angel,
    Vc,
    Grant,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Scenario {
    /// ISO 3166-1 alpha-2 launch market.
    pub market: String,
    pub funding: Funding,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Report {
    pub idea_id: String,
    pub version: u32,
    pub scenario: Scenario,
    pub thesis: String,
    pub dimensions: Vec<Dimension>,
    pub findings: Vec<Finding>,
    pub assumptions: Vec<Assumption>,
    pub sources: Vec<Source>,
    #[serde(default = "default_gate")]
    pub gate: f64,
    /// Absent = legacy flat model; `2` = scoring model 2 (set by the API on version 1, never changes).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scoring_model: Option<u8>,
    pub created_at: String,
    /// What this idea needs from its builder (3 to 12). Absent = the engine's standard list.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fit_requirements: Option<Vec<IdeaRequirement>>,
}

/// `report.schema.json#/$defs/CapabilityId`: the capability ids of the engine's ontology.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CapabilityId {
    ProductEng,
    Mobile,
    Cloud,
    Security,
    Design,
    Pm,
    B2bSales,
    DomainFood,
    Legal,
    Ops,
    FinanceOps,
    Ai,
    Data,
    LanguagePl,
    UsPresence,
    Fundraising,
}

impl CapabilityId {
    pub const ALL: [Self; 16] = [
        Self::ProductEng,
        Self::Mobile,
        Self::Cloud,
        Self::Security,
        Self::Design,
        Self::Pm,
        Self::B2bSales,
        Self::DomainFood,
        Self::Legal,
        Self::Ops,
        Self::FinanceOps,
        Self::Ai,
        Self::Data,
        Self::LanguagePl,
        Self::UsPresence,
        Self::Fundraising,
    ];

    /// The ontology key (the serde name).
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ProductEng => "product_eng",
            Self::Mobile => "mobile",
            Self::Cloud => "cloud",
            Self::Security => "security",
            Self::Design => "design",
            Self::Pm => "pm",
            Self::B2bSales => "b2b_sales",
            Self::DomainFood => "domain_food",
            Self::Legal => "legal",
            Self::Ops => "ops",
            Self::FinanceOps => "finance_ops",
            Self::Ai => "ai",
            Self::Data => "data",
            Self::LanguagePl => "language_pl",
            Self::UsPresence => "us_presence",
            Self::Fundraising => "fundraising",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RequirementLevel {
    Working,
    Strong,
    Proven,
}

/// `report.schema.json#/$defs/IdeaRequirement`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct IdeaRequirement {
    pub capability: CapabilityId,
    pub level: RequirementLevel,
    pub critical: bool,
    pub reason: String,
}

/// Rules of a requirement list, shared by `graph.coverage` and the `setFitRequirements` op:
/// 3 to 12 items, unique capabilities, at least one critical. `Err` says which rule broke.
pub fn check_fit_requirements(list: &[IdeaRequirement]) -> Result<(), &'static str> {
    if !(3..=12).contains(&list.len()) {
        return Err("needs 3 to 12 requirements");
    }
    if list
        .iter()
        .enumerate()
        .any(|(i, a)| list[..i].iter().any(|b| b.capability == a.capability))
    {
        return Err("each capability may appear once");
    }
    if !list.iter().any(|r| r.critical) {
        return Err("needs at least one critical requirement");
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Dimension {
    pub key: String,
    pub label: String,
    pub weight: f64,
    pub score: f64,
    #[serde(default)]
    pub manual: bool,
    pub owner: PersonaId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assessed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rationale: Option<String>,
    /// Ids of findings on this dimension that justify the score (max 12).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence_ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub would_change: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Finding {
    /// Anchor id, e.g. `finding:compliance:0`.
    pub id: String,
    pub persona: PersonaId,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dimension: Option<String>,
    pub grounding: Grounding,
    /// Empty means all markets.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub markets: Vec<String>,
    #[serde(default)]
    pub founder_input: bool,
    /// Set only by services/api when it applies a founder-answer patch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<FindingAnswer>,
}

/// `report.schema.json#/$defs/Finding/properties/answer`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FindingAnswer {
    pub question_id: String,
    pub verdict: FindingAnswerVerdict,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FindingAnswerVerdict {
    Accepted,
    Partial,
}

/// Every claim is cited, tied to builder-graph nodes, or an explicit estimate.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum Grounding {
    #[serde(rename_all = "camelCase")]
    Cited {
        source_ids: Vec<u32>,
    },
    #[serde(rename_all = "camelCase")]
    Graph {
        node_ids: Vec<String>,
    },
    Estimate {
        method: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AssumptionStatus {
    Open,
    Pass,
    Fail,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Assumption {
    pub id: String,
    pub text: String,
    pub status: AssumptionStatus,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tested_by: Vec<PersonaId>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SourceKind {
    Statute,
    Regulation,
    CaseLaw,
    GovernmentData,
    IndustryData,
    Research,
    Company,
    Pricing,
    Docs,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Source {
    pub id: u32,
    pub title: String,
    pub publisher: String,
    pub kind: SourceKind,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quote: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retrieved_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_key: Option<String>,
}

// ---------- patch.schema.json ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AuthorKind {
    Persona,
    Founder,
    System,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Author {
    pub kind: AuthorKind,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReportPatch {
    pub idea_id: String,
    pub base_version: u32,
    pub author: Author,
    pub reason: String,
    pub ops: Vec<Op>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub enum Op {
    AddFinding {
        finding: Finding,
    },
    #[serde(rename_all = "camelCase")]
    RemoveFinding {
        finding_id: String,
    },
    #[serde(rename_all = "camelCase")]
    SetAssumption {
        assumption_id: String,
        status: AssumptionStatus,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        text: Option<String>,
    },
    SetThesis {
        thesis: String,
    },
    #[serde(rename_all = "camelCase")]
    SetScore {
        dimension: String,
        score: f64,
        #[serde(default)]
        manual: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rationale: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        evidence_ids: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        would_change: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    AdjustScore {
        dimension: String,
        delta: f64,
        /// Deprecated free text; legacy reports still need it or `evidence_ids`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        evidence: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rationale: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        evidence_ids: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        would_change: Option<String>,
    },
    SetScenario {
        scenario: Scenario,
    },
    AddSource {
        source: Source,
    },
    SetFitRequirements {
        requirements: Vec<IdeaRequirement>,
    },
}

// ---------- graph.schema.json ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum NodeType {
    Person,
    Skill,
    Domain,
    Role,
    Org,
    Education,
    Place,
    Asset,
    Finance,
    Constraint,
    Goal,
    Idea,
    Preference,
    Unknown,
}

/// `profile`: agents read. `private`: agents get derived values only.
/// `style`: plan formatting only, never scoring.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Tier {
    Profile,
    Private,
    Style,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Confidence {
    None,
    Low,
    Medium,
    High,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NodeStatus {
    Imported,
    Confirmed,
    Resolved,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Node {
    pub id: String,
    #[serde(rename = "type")]
    pub node_type: NodeType,
    pub label: String,
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    pub props: Map<String, Value>,
    /// Skill proficiency: 1 working, 2 strong, 3 production-proven.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub level: Option<f64>,
    pub tier: Tier,
    pub conf: Confidence,
    pub status: NodeStatus,
    pub src: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Edge {
    pub s: String,
    pub rel: String,
    pub t: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BuilderGraph {
    pub user_id: String,
    pub version: u32,
    pub nodes: Vec<Node>,
    pub edges: Vec<Edge>,
}

impl BuilderGraph {
    pub fn node(&self, id: &str) -> Option<&Node> {
        self.nodes.iter().find(|n| n.id == id)
    }
}

// ---------- ui-action.schema.json ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UiActionKind {
    Navigate,
    Click,
    Type,
    Focus,
    Select,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UiAction {
    pub step: u32,
    pub kind: UiActionKind,
    /// Semantic anchor `<area>:<id>[:<sub>]`, never a CSS selector.
    pub anchor: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(default)]
    pub requires_confirm: bool,
}

// ---------- engine.schema.json ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum EngineOp {
    #[serde(rename = "score.overall")]
    ScoreOverall,
    #[serde(rename = "score.assess")]
    ScoreAssess,
    #[serde(rename = "score.applyPatch")]
    ScoreApplyPatch,
    #[serde(rename = "graph.coverage")]
    GraphCoverage,
    #[serde(rename = "graph.founderFit")]
    GraphFounderFit,
    #[serde(rename = "graph.capabilities")]
    GraphCapabilities,
    #[serde(rename = "finance.plan")]
    FinancePlan,
    #[serde(rename = "finance.unitEconomics")]
    FinanceUnitEconomics,
    #[serde(rename = "search.query")]
    SearchQuery,
    #[serde(rename = "sensitivity.filter")]
    SensitivityFilter,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EngineCall {
    pub op: EngineOp,
    pub input: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Requirement {
    pub capability: String,
    pub need: f64,
    pub critical: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CoverageStatus {
    Covered,
    Partial,
    Gap,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PlanMode {
    You,
    Learn,
    Outsource,
    Advisor,
    Partner,
    Confirm,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CoverageRow {
    pub capability: String,
    pub need: f64,
    pub have: f64,
    pub status: CoverageStatus,
    /// Graph node ids providing the evidence.
    pub via: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<PlanMode>,
}

/// `engine.schema.json#/$defs/Verdict`. `needs-evidence` comes only from `score.assess` (model 2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Verdict {
    Go,
    Conditional,
    NoGo,
    NeedsEvidence,
    Incomplete,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ConfidenceLevel {
    Low,
    Medium,
    High,
}

/// Weight lens: the report's `scenario.funding`.
pub type Lens = Funding;

/// `engine.schema.json#/$defs/AssessInput`: input of `score.assess`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AssessInput {
    pub report: Report,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvidenceCounts {
    pub cited_sources: u32,
    pub graph_findings: u32,
    pub estimates: u32,
    pub accepted_answers: u32,
}

/// Extra evidence that, on its own, reaches the next level.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvidenceDelta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cited_sources: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub graph_findings: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accepted_answers: Option<u32>,
}

/// Levels a dimension can still reach (`low` is never a target).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NextLevelTarget {
    Medium,
    High,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NextLevel {
    pub level: NextLevelTarget,
    pub alternatives: Vec<EvidenceDelta>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DimensionAssessment {
    pub key: String,
    pub assessed: bool,
    pub score: f64,
    /// Rubric band index 1..=5; absent when not assessed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub band: Option<u8>,
    pub weight_points: f64,
    /// `weight_points` / sum of all points, 0..=1.
    pub weight_share: f64,
    pub core: bool,
    pub confidence: ConfidenceLevel,
    pub evidence: EvidenceCounts,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_level: Option<NextLevel>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Dealbreaker {
    pub dimension: String,
    pub score: f64,
    pub confidence: ConfidenceLevel,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ReasonCode {
    Incomplete,
    Dealbreaker,
    LowConfidence,
    BelowNoGoFloor,
    CoreLowConfidence,
    CoreUnassessed,
    UnconfirmedLowScore,
    BelowGate,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Reason {
    pub code: ReasonCode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dimension: Option<String>,
}

/// `engine.schema.json#/$defs/Assessment`: output of `score.assess`, stored as `VersionSummary.assessment`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Assessment {
    /// Scoring model applied: 1 (legacy) or 2.
    pub model: u8,
    pub lens: Lens,
    pub gate: f64,
    pub overall: f64,
    pub verdict: Verdict,
    pub confidence: ConfidenceLevel,
    pub assessed: u32,
    pub total: u32,
    pub dimensions: Vec<DimensionAssessment>,
    pub dealbreakers: Vec<Dealbreaker>,
    pub reasons: Vec<Reason>,
    /// Keys of assessed dimensions at low confidence, by weight points descending then canonical order.
    pub missing_evidence: Vec<String>,
}

/// `report.schema.json#/$defs/VersionSummary`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VersionSummary {
    pub version: u32,
    pub author: String,
    pub reason: String,
    pub overall: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verdict: Option<Verdict>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confidence: Option<ConfidenceLevel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assessment: Option<Assessment>,
    pub created_at: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn roundtrip<T: Serialize + for<'de> Deserialize<'de> + PartialEq + std::fmt::Debug>(v: Value) {
        let parsed: T = serde_json::from_value(v.clone()).expect("parse");
        let back = serde_json::to_value(&parsed).expect("serialize");
        let again: T = serde_json::from_value(back).expect("reparse");
        assert_eq!(parsed, again);
    }

    #[test]
    fn report_roundtrip() {
        roundtrip::<Report>(json!({
            "ideaId": "shiftplate", "version": 1,
            "scenario": {"market": "PL", "funding": "angel"},
            "thesis": "Hospital canteens sell end-of-shift surplus to night staff.",
            "dimensions": [{"key": "competition", "label": "Competition", "weight": 1.25, "score": 6.5, "owner": "intel"}],
            "findings": [{"id": "finding:intel:0", "persona": "intel", "text": "No closed-loop player found.",
                          "grounding": {"kind": "estimate", "method": "search negative"}}],
            "assumptions": [{"id": "A3", "text": "Caterer pays a site fee", "status": "open", "testedBy": ["cfo"]}],
            "sources": [{"id": 11, "title": "PZP", "publisher": "ISAP", "kind": "statute", "url": "https://isap.sejm.gov.pl"}],
            "createdAt": "2026-12-22T10:00:00Z"
        }));
    }

    #[test]
    fn grounding_variants() {
        roundtrip::<Grounding>(json!({"kind": "cited", "sourceIds": [1, 2]}));
        roundtrip::<Grounding>(json!({"kind": "graph", "nodeIds": ["s_py"]}));
        roundtrip::<Grounding>(json!({"kind": "estimate", "method": "bottom-up"}));
        assert!(serde_json::from_value::<Grounding>(json!({"kind": "vibes"})).is_err());
    }

    #[test]
    fn patch_roundtrip_every_op() {
        roundtrip::<ReportPatch>(json!({
            "ideaId": "shiftplate", "baseVersion": 3,
            "author": {"kind": "persona", "id": "compliance", "runId": "r1"},
            "reason": "Mark A4 after founder answer",
            "ops": [
                {"op": "setAssumption", "assumptionId": "A4", "status": "pass"},
                {"op": "setAssumption", "assumptionId": "A5", "status": "open", "text": "Fee is negotiable"},
                {"op": "setThesis", "thesis": "A sharper thesis statement."},
                {"op": "removeFinding", "findingId": "finding:x:0"},
                {"op": "setScore", "dimension": "regulatory", "score": 6.0, "manual": true},
                {"op": "adjustScore", "dimension": "gtm", "delta": 0.5, "evidence": "Q&A q5 convincing"},
                {"op": "setScenario", "scenario": {"market": "US", "funding": "bootstrapped"}},
                {"op": "addSource", "source": {"id": 30, "title": "t", "publisher": "p", "kind": "docs", "url": "https://x.dev"}},
                {"op": "setFitRequirements", "requirements": [{"capability": "legal", "level": "strong", "critical": true, "reason": "Contracts"}]},
                {"op": "addFinding", "finding": {"id": "finding:cfo:9", "persona": "cfo", "text": "Fee confirmed",
                    "grounding": {"kind": "cited", "sourceIds": [30]}, "founderInput": true}}
            ]
        }));
    }

    #[test]
    fn graph_ui_engine_roundtrip() {
        roundtrip::<BuilderGraph>(json!({
            "userId": "u1", "version": 2,
            "nodes": [{"id": "s_py", "type": "Skill", "label": "Python", "level": 3, "tier": "profile",
                       "conf": "high", "status": "confirmed", "src": "import:cv"}],
            "edges": [{"s": "me", "rel": "HAS_SKILL", "t": "s_py"}]
        }));
        roundtrip::<UiAction>(
            json!({"step": 0, "kind": "click", "anchor": "tab:personas", "label": "tab › Persona assessments"}),
        );
        roundtrip::<EngineCall>(json!({"op": "graph.coverage", "input": {}}));
        roundtrip::<CoverageRow>(
            json!({"capability": "design", "need": 2, "have": 0.4, "status": "partial", "via": ["s_next"], "plan": "outsource"}),
        );
        roundtrip::<Requirement>(
            json!({"capability": "legal", "need": 2, "critical": true, "phase": "Pilot"}),
        );
    }

    #[test]
    fn fit_requirements_roundtrip_and_reject_unknown_values() {
        let doc = json!({
            "ideaId": "cargo-bike-rental", "version": 2,
            "scenario": {"market": "NL", "funding": "vc"},
            "thesis": "Rent cargo bikes to families for weekend errands.",
            "dimensions": [], "findings": [], "assumptions": [], "sources": [], "createdAt": "2026-12-22T10:00:00Z",
            "fitRequirements": [{"capability": "b2b_sales", "level": "proven", "critical": true, "reason": "Sells to shops"}]
        });
        let r: Report = serde_json::from_value(doc.clone()).unwrap();
        assert_eq!(
            serde_json::to_value(&r).unwrap()["fitRequirements"],
            doc["fitRequirements"]
        );
        for bad in [
            json!({"capability": "telepathy", "level": "proven", "critical": true, "reason": "abc"}),
            json!({"capability": "legal", "level": "idea", "critical": true, "reason": "abc"}),
            json!({"capability": "legal", "level": "strong", "critical": true, "reason": "abc", "note": "x"}),
        ] {
            assert!(serde_json::from_value::<IdeaRequirement>(bad).is_err());
        }
        for c in CapabilityId::ALL {
            assert_eq!(serde_json::to_value(c).unwrap(), json!(c.as_str()));
        }
    }

    /// `ALL` is hand-kept. Serde names every variant when it refuses an unknown one, so a variant
    /// missing from `ALL` shows up here.
    #[test]
    fn capability_all_lists_every_variant() {
        let err = serde_json::from_value::<CapabilityId>(json!("?")).unwrap_err();
        let names: Vec<String> = CapabilityId::ALL
            .iter()
            .map(|c| format!("`{}`", c.as_str()))
            .collect();
        assert_eq!(
            err.to_string(),
            format!("unknown variant `?`, expected one of {}", names.join(", "))
        );
    }

    #[test]
    fn old_documents_still_deserialise() {
        // Stored before the scoring model: none of the new fields.
        let r: Report = serde_json::from_value(json!({
            "ideaId": "cargo-bike-rental", "version": 3,
            "scenario": {"market": "NL", "funding": "bootstrapped"},
            "thesis": "Rent cargo bikes to families for weekend errands.",
            "dimensions": [{"key": "market", "label": "Market size", "weight": 1, "score": 5, "owner": "market"}],
            "findings": [{"id": "finding:market:0", "persona": "market", "text": "About 40 shops.",
                          "grounding": {"kind": "cited", "sourceIds": [1]}}],
            "assumptions": [], "sources": [], "createdAt": "2026-12-22T10:00:00Z"
        }))
        .unwrap();
        assert_eq!(r.scoring_model, None);
        assert_eq!(r.fit_requirements, None);
        assert_eq!(r.dimensions[0].evidence_ids, None);
        assert_eq!(r.findings[0].answer, None);
        let back = serde_json::to_value(&r).unwrap();
        assert!(back.get("scoringModel").is_none());
        assert!(back["dimensions"][0].get("rationale").is_none());
        let p: ReportPatch = serde_json::from_value(json!({
            "ideaId": "cargo-bike-rental", "baseVersion": 1, "author": {"kind": "persona", "id": "cfo"},
            "reason": "Margin check",
            "ops": [{"op": "adjustScore", "dimension": "economics", "delta": -1, "evidence": "Founder answer q3"},
                    {"op": "setScore", "dimension": "market", "score": 5.5}]
        }))
        .unwrap();
        match &p.ops[0] {
            Op::AdjustScore {
                evidence,
                evidence_ids,
                ..
            } => {
                assert_eq!(evidence.as_deref(), Some("Founder answer q3"));
                assert!(evidence_ids.is_none());
            }
            other => panic!("unexpected {other:?}"),
        }
        let v: VersionSummary = serde_json::from_value(
            json!({"version": 3, "author": "founder:local", "reason": "edit", "overall": 6.3, "createdAt": "2026-12-22T10:00:00Z"}),
        )
        .unwrap();
        assert!(v.assessment.is_none() && v.verdict.is_none());
    }

    #[test]
    fn scoring_model_fields_roundtrip() {
        roundtrip::<Report>(json!({
            "ideaId": "cargo-bike-rental", "version": 2, "scoringModel": 2,
            "scenario": {"market": "NL", "funding": "vc"},
            "thesis": "Rent cargo bikes to families for weekend errands.",
            "dimensions": [{"key": "market", "label": "Market size", "weight": 1, "score": 6, "owner": "market", "assessed": true,
                            "rationale": "Meets the Solid local band.", "evidenceIds": ["f-market-count"], "wouldChange": "A dataset count"}],
            "findings": [{"id": "f-market-count", "persona": "market", "text": "About 4000 buyers.", "dimension": "market",
                          "grounding": {"kind": "cited", "sourceIds": [1]}, "answer": {"questionId": "q-1", "verdict": "partial"}}],
            "assumptions": [], "sources": [], "createdAt": "2026-12-22T10:00:00Z"
        }));
        roundtrip::<ReportPatch>(json!({
            "ideaId": "cargo-bike-rental", "baseVersion": 2, "author": {"kind": "persona", "id": "market"}, "reason": "score",
            "ops": [{"op": "setScore", "dimension": "market", "score": 6, "rationale": "Meets the Solid local band.",
                     "evidenceIds": ["f1"], "wouldChange": "More counts"},
                    {"op": "adjustScore", "dimension": "market", "delta": 1, "rationale": "Answer confirmed the count.",
                     "evidenceIds": ["f2"], "wouldChange": "A second dataset"}]
        }));
        assert!(serde_json::from_value::<Finding>(json!({"id": "f", "persona": "cfo", "text": "abc",
            "grounding": {"kind": "estimate", "method": "bottom-up"}, "answer": {"questionId": "q", "verdict": "rejected"}}))
        .is_err());
    }

    #[test]
    fn verdict_confidence_and_assessment_roundtrip() {
        for (v, s) in [
            (Verdict::Go, "go"),
            (Verdict::Conditional, "conditional"),
            (Verdict::NoGo, "no-go"),
            (Verdict::NeedsEvidence, "needs-evidence"),
            (Verdict::Incomplete, "incomplete"),
        ] {
            assert_eq!(serde_json::to_value(v).unwrap(), json!(s));
            assert_eq!(serde_json::from_value::<Verdict>(json!(s)).unwrap(), v);
        }
        assert!(serde_json::from_value::<Verdict>(json!("maybe")).is_err());
        assert!(
            ConfidenceLevel::Low < ConfidenceLevel::Medium
                && ConfidenceLevel::Medium < ConfidenceLevel::High
        );
        assert!(serde_json::from_value::<ConfidenceLevel>(json!("none")).is_err());
        roundtrip::<EngineCall>(json!({"op": "score.assess", "input": {}}));
        let assessment = json!({
            "model": 2, "lens": "bootstrapped", "gate": 6.5, "overall": 7.6111, "verdict": "no-go", "confidence": "high",
            "assessed": 9, "total": 9,
            "dimensions": [
                {"key": "customer", "assessed": true, "score": 3, "band": 2, "weightPoints": 3, "weightShare": 0.1667, "core": true,
                 "confidence": "high", "evidence": {"citedSources": 3, "graphFindings": 0, "estimates": 0, "acceptedAnswers": 0}},
                {"key": "regulatory", "assessed": true, "score": 7, "band": 4, "weightPoints": 1, "weightShare": 0.0556, "core": true,
                 "confidence": "medium", "evidence": {"citedSources": 1, "graphFindings": 0, "estimates": 2, "acceptedAnswers": 0},
                 "nextLevel": {"level": "high", "alternatives": [{"citedSources": 2}, {"citedSources": 1, "acceptedAnswers": 1}]}},
                {"key": "gtm", "assessed": false, "score": 5, "weightPoints": 2, "weightShare": 0.1111, "core": false,
                 "confidence": "low", "evidence": {"citedSources": 0, "graphFindings": 0, "estimates": 0, "acceptedAnswers": 0}}
            ],
            "dealbreakers": [{"dimension": "customer", "score": 3, "confidence": "high"}],
            "reasons": [{"code": "dealbreaker", "dimension": "customer"}, {"code": "below-gate"}],
            "missingEvidence": ["gtm"]
        });
        roundtrip::<Assessment>(assessment.clone());
        roundtrip::<VersionSummary>(json!({
            "version": 4, "author": "persona:market", "reason": "score", "overall": 7.6111, "verdict": "no-go",
            "confidence": "high", "assessment": assessment, "createdAt": "2026-12-22T10:00:00Z"
        }));
        assert!(serde_json::from_value::<Reason>(json!({"code": "vibes"})).is_err());
        assert!(serde_json::from_value::<EvidenceDelta>(json!({"estimates": 1})).is_err());
    }

    #[test]
    fn unknown_fields_rejected() {
        let bad = json!({"s": "a", "rel": "X", "t": "b", "extra": 1});
        assert!(serde_json::from_value::<Edge>(bad).is_err());
    }
}
