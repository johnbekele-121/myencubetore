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
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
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
    SetScore {
        dimension: String,
        score: f64,
        #[serde(default)]
        manual: bool,
    },
    AdjustScore {
        dimension: String,
        delta: f64,
        evidence: String,
    },
    SetScenario {
        scenario: Scenario,
    },
    AddSource {
        source: Source,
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
    fn unknown_fields_rejected() {
        let bad = json!({"s": "a", "rel": "X", "t": "b", "extra": 1});
        assert!(serde_json::from_value::<Edge>(bad).is_err());
    }
}
