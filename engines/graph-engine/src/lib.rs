//! Builder-graph capability coverage, founder fit and agent context.
//!
//! The ontology (capabilities, `ENABLES` weights, playbook modes, idea
//! requirements) is data in `data/ontology.json`, embedded at compile time.
//! Identity attributes have no node type in the schema and are never read here.

use std::collections::BTreeMap;
use std::sync::OnceLock;

use contracts_types::{
    check_fit_requirements, BuilderGraph, CoverageRow, CoverageStatus, Funding, IdeaRequirement,
    Node, NodeStatus, NodeType, PlanMode, Requirement, RequirementLevel, Scenario, Tier,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use thiserror::Error;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeaRequirements {
    pub base: Vec<Requirement>,
    #[serde(default)]
    pub by_market: BTreeMap<String, Vec<Requirement>>,
    #[serde(default)]
    pub by_funding: BTreeMap<String, Vec<Requirement>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ontology {
    pub capabilities: BTreeMap<String, String>,
    pub enables: BTreeMap<String, BTreeMap<String, f64>>,
    #[serde(default)]
    pub unknown_when: BTreeMap<String, String>,
    pub playbook: BTreeMap<String, PlanMode>,
    pub ideas: BTreeMap<String, IdeaRequirements>,
}

#[derive(Debug, Error, PartialEq)]
pub enum GraphError {
    #[error("unknown idea {0}")]
    UnknownIdea(String),
    #[error("requirements: {0}")]
    BadRequirements(String),
}

impl GraphError {
    /// Stable machine code for the engine envelope.
    pub fn code(&self) -> &'static str {
        match self {
            Self::UnknownIdea(_) => "unknown_idea",
            Self::BadRequirements(_) => "bad_requirements",
        }
    }
}

/// Embedded default ontology.
pub fn ontology() -> &'static Ontology {
    static O: OnceLock<Ontology> = OnceLock::new();
    O.get_or_init(|| {
        serde_json::from_str(include_str!("../data/ontology.json")).expect("valid ontology.json")
    })
}

/// Idea id whose requirements apply to any idea without its own entry.
pub const DEFAULT_IDEA: &str = "_default";

/// Capability id → label, for tagging evidence and for prompts.
pub fn capabilities(o: &Ontology) -> &BTreeMap<String, String> {
    &o.capabilities
}

/// Requirements for an idea (or the `_default` set when unknown) under a scenario: base + market-specific (or `*`) + funding-specific.
pub fn requirements(
    o: &Ontology,
    idea: &str,
    sc: &Scenario,
) -> Result<Vec<Requirement>, GraphError> {
    let i = o
        .ideas
        .get(idea)
        .or_else(|| o.ideas.get(DEFAULT_IDEA))
        .ok_or_else(|| GraphError::UnknownIdea(idea.into()))?;
    let mut r = i.base.clone();
    if let Some(m) = i.by_market.get(&sc.market).or_else(|| i.by_market.get("*")) {
        r.extend(m.iter().cloned());
    }
    if let Some(x) = i.by_funding.get(funding_key(sc.funding)) {
        r.extend(x.iter().cloned());
    }
    Ok(r)
}

fn funding_key(f: Funding) -> &'static str {
    match f {
        Funding::Bootstrapped => "bootstrapped",
        Funding::Angel => "angel",
        Funding::Vc => "vc",
        Funding::Grant => "grant",
    }
}

/// Requirements to judge an idea against. Without a list: [`requirements`], unchanged. With the
/// idea's own list: that list (working/strong/proven = need 1/2/3), `idea` ignored, followed by the
/// `_default` funding extras for capabilities it does not name.
///
/// So a scenario change can have no effect once an idea has its own list: market extras are never
/// appended, and a capability the list names keeps the list's level whatever the funding (a listed
/// `fundraising` fixes its level).
pub fn requirements_for(
    o: &Ontology,
    idea: &str,
    sc: &Scenario,
    list: Option<&[IdeaRequirement]>,
) -> Result<Vec<Requirement>, GraphError> {
    let Some(list) = list else {
        return requirements(o, idea, sc);
    };
    check_fit_requirements(list).map_err(|why| GraphError::BadRequirements(why.into()))?;
    let mut r: Vec<Requirement> = list
        .iter()
        .map(|w| Requirement {
            capability: w.capability.as_str().into(),
            need: match w.level {
                RequirementLevel::Working => 1.0,
                RequirementLevel::Strong => 2.0,
                RequirementLevel::Proven => 3.0,
            },
            critical: w.critical,
            phase: None,
        })
        .collect();
    let extras = o
        .ideas
        .get(DEFAULT_IDEA)
        .and_then(|d| d.by_funding.get(funding_key(sc.funding)));
    for x in extras.into_iter().flatten() {
        if !r.iter().any(|have| have.capability == x.capability) {
            r.push(x.clone());
        }
    }
    Ok(r)
}

/// Contribution level of a node: skills use their level, unknowns count 0, other evidence counts 3.
fn node_level(n: &Node) -> f64 {
    match n.node_type {
        NodeType::Skill => n
            .level
            .or_else(|| n.props.get("level").and_then(Value::as_f64))
            .unwrap_or(0.0),
        NodeType::Unknown => 0.0,
        _ => 3.0,
    }
}

/// True when `props.capabilities` (array of ids) contains `cap`.
fn is_tagged(n: &Node, cap: &str) -> bool {
    n.props
        .get("capabilities")
        .and_then(Value::as_array)
        .is_some_and(|a| a.iter().any(|v| v.as_str() == Some(cap)))
}

fn round1(x: f64) -> f64 {
    (x * 10.0).round() / 10.0
}

/// How much of a capability the graph provides: strongest contributor plus a
/// quarter of the second, capped at 3. Returns the value and the evidence node ids.
pub fn have(o: &Ontology, g: &BuilderGraph, cap: &str) -> (f64, Vec<String>) {
    let mut c: Vec<(f64, &str)> = o
        .enables
        .iter()
        .filter_map(|(id, m)| Some((m.get(cap)?, g.node(id)?)))
        .map(|(w, n)| (node_level(n) * w, n.id.as_str()))
        .collect();
    if o.capabilities.contains_key(cap) {
        let tagged: Vec<(f64, &str)> = g
            .nodes
            .iter()
            .filter(|n| n.tier == Tier::Profile && is_tagged(n, cap))
            .filter(|n| !c.iter().any(|x| x.1 == n.id))
            .map(|n| (node_level(n), n.id.as_str()))
            .collect();
        c.extend(tagged);
    }
    c.sort_by(|a, b| b.0.total_cmp(&a.0));
    let v = match c.as_slice() {
        [] => 0.0,
        [a] => a.0,
        [a, b, ..] => a.0 + 0.25 * b.0,
    };
    (
        round1(v.min(3.0)),
        c.iter().take(2).map(|x| x.1.to_string()).collect(),
    )
}

/// One row per requirement with status and staffing plan.
pub fn coverage(o: &Ontology, g: &BuilderGraph, reqs: &[Requirement]) -> Vec<CoverageRow> {
    reqs.iter()
        .map(|r| {
            let (h, via) = have(o, g, &r.capability);
            let unknown = o
                .unknown_when
                .get(&r.capability)
                .is_some_and(|u| g.node(u).is_some());
            let status = if unknown {
                CoverageStatus::Unknown
            } else if h >= r.need {
                CoverageStatus::Covered
            } else if h > 0.0 {
                CoverageStatus::Partial
            } else {
                CoverageStatus::Gap
            };
            let plan = if status == CoverageStatus::Covered {
                Some(PlanMode::You)
            } else {
                o.playbook.get(&r.capability).copied()
            };
            CoverageRow {
                capability: r.capability.clone(),
                need: r.need,
                have: h,
                status,
                via,
                plan,
            }
        })
        .collect()
}

/// Hours per week from the node linked by `AVAILABLE`: a confirmed fact's
/// `value`, else an unknown's `estimate`, else 10.
pub fn hours_per_week(g: &BuilderGraph) -> (f64, bool) {
    g.edges
        .iter()
        .filter(|e| e.rel == "AVAILABLE")
        .filter_map(|e| g.node(&e.t))
        .find_map(|n| match n.node_type {
            NodeType::Unknown => n
                .props
                .get("estimate")
                .and_then(Value::as_f64)
                .map(|v| (v, false)),
            _ => n
                .props
                .get("value")
                .and_then(Value::as_f64)
                .map(|v| (v, true)),
        })
        .unwrap_or((10.0, false))
}

/// Unresolved constraints flagged `blocking` cost 0.25 each.
fn blocking_constraints(g: &BuilderGraph) -> impl Iterator<Item = &Node> {
    g.nodes.iter().filter(|n| {
        n.node_type == NodeType::Constraint
            && n.status != NodeStatus::Resolved
            && n.props
                .get("blocking")
                .and_then(Value::as_bool)
                .unwrap_or(false)
    })
}

/// Founder fit 0–10: 2 + 8 × weighted coverage (critical capabilities weigh 2),
/// minus 0.25 per blocking constraint, minus 0.5 below 8 h/week. Rounded to 0.1.
pub fn founder_fit(rows: &[CoverageRow], reqs: &[Requirement], g: &BuilderGraph) -> f64 {
    let (mut num, mut den) = (0.0, 0.0);
    for (row, req) in rows.iter().zip(reqs) {
        let w = if req.critical { 2.0 } else { 1.0 };
        num += w * row.have.min(row.need);
        den += w * row.need;
    }
    let mut s = 2.0 + 8.0 * if den > 0.0 { num / den } else { 0.0 };
    s -= 0.25 * blocking_constraints(g).count() as f64;
    if hours_per_week(g).0 < 8.0 {
        s -= 0.5;
    }
    round1(s.clamp(0.0, 10.0))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentContext {
    pub graph_version: u32,
    pub covered: Vec<Value>,
    pub gaps: Vec<Value>,
    pub constraints: Vec<Value>,
    pub capacity: Value,
    pub finance_derived: Value,
    pub planning_style: Vec<String>,
    pub never_used: Vec<&'static str>,
}

/// What agents receive. Evidence is referenced by node id only; `private`
/// nodes contribute nothing but the caller-supplied derived finance values;
/// `style` labels appear only when `use_style` is set. No node props are copied.
pub fn agent_context(
    g: &BuilderGraph,
    rows: &[CoverageRow],
    finance_derived: Value,
    use_style: bool,
) -> AgentContext {
    let visible = |id: &str| g.node(id).is_some_and(|n| n.tier == Tier::Profile);
    let (hours, confirmed) = hours_per_week(g);
    AgentContext {
        graph_version: g.version,
        covered: rows
            .iter()
            .filter(|r| r.status == CoverageStatus::Covered)
            .map(|r| json!({"capability": r.capability, "evidence": r.via.iter().filter(|v| visible(v)).collect::<Vec<_>>()}))
            .collect(),
        gaps: rows
            .iter()
            .filter(|r| r.status != CoverageStatus::Covered)
            .map(|r| json!({"capability": r.capability, "status": r.status, "plan": r.plan}))
            .collect(),
        constraints: blocking_constraints(g)
            .filter(|n| n.tier == Tier::Profile)
            .map(|n| json!({"id": n.id}))
            .collect(),
        capacity: json!({"hoursPerWeek": hours, "hoursConfirmed": confirmed}),
        finance_derived,
        planning_style: if use_style {
            g.nodes.iter().filter(|n| n.tier == Tier::Style).map(|n| n.label.clone()).collect()
        } else {
            vec![]
        },
        never_used: vec!["nationality", "age", "health", "religion", "family", "appearance"],
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use contracts_types::{Funding, IdeaRequirement};

    /// Synthetic "Example builder": a backend/cloud engineer with no sales, design or food-service evidence.
    fn example() -> BuilderGraph {
        let n = |id: &str, t: &str, level: Option<f64>, tier: &str, props: Value| -> Value {
            json!({"id": id, "type": t, "label": id, "level": level, "tier": tier, "conf": "high",
                   "status": "imported", "src": "fixture", "props": props})
        };
        let nodes = vec![
            n("me", "Person", None, "profile", json!({})),
            n("s_py", "Skill", Some(3.0), "profile", json!({})),
            n("s_sysd", "Skill", Some(3.0), "profile", json!({})),
            n("s_next", "Skill", Some(2.0), "profile", json!({})),
            n("s_aws", "Skill", Some(3.0), "profile", json!({})),
            n("s_secnet", "Skill", Some(2.0), "profile", json!({})),
            n("s_sre", "Skill", Some(3.0), "profile", json!({})),
            n("s_data", "Skill", Some(3.0), "profile", json!({})),
            n("s_agentic", "Skill", Some(3.0), "profile", json!({})),
            n("r_re", "Role", None, "profile", json!({})),
            n(
                "u_pl",
                "Unknown",
                None,
                "profile",
                json!({"ask": "Polish level?"}),
            ),
            n(
                "u_hours",
                "Unknown",
                None,
                "profile",
                json!({"estimate": 10}),
            ),
            n("f_net", "Finance", None, "private", json!({"value": 9999})),
            n(
                "c_job",
                "Constraint",
                None,
                "profile",
                json!({"blocking": true}),
            ),
            n("p_rhythm", "Preference", None, "style", json!({})),
        ];
        serde_json::from_value(json!({"userId": "u_example", "version": 1, "nodes": nodes,
            "edges": [{"s": "me", "rel": "AVAILABLE", "t": "u_hours"}]}))
        .unwrap()
    }

    fn sc(m: &str, f: Funding) -> Scenario {
        Scenario {
            market: m.into(),
            funding: f,
        }
    }

    #[test]
    fn have_is_max_plus_quarter_second() {
        let (v, via) = have(ontology(), &example(), "product_eng");
        // s_py 3×1 and s_sysd 3×1 → 3 + 0.75 capped at 3
        assert_eq!(v, 3.0);
        assert_eq!(via.len(), 2);
        let (m, _) = have(ontology(), &example(), "mobile"); // s_next 2×0.6
        assert_eq!(m, 1.2);
        assert_eq!(have(ontology(), &example(), "legal").0, 0.0);
    }

    fn with_tagged(extra: Vec<Value>) -> BuilderGraph {
        let mut g = example();
        for v in extra {
            g.nodes.push(serde_json::from_value(v).unwrap());
        }
        g
    }

    fn tagged(id: &str, level: f64, tier: &str, caps: Value) -> Value {
        json!({"id": id, "type": "Skill", "label": id, "level": level, "tier": tier, "conf": "high",
               "status": "imported", "src": "fixture", "props": {"capabilities": caps}})
    }

    #[test]
    fn unknown_idea_falls_back_to_default() {
        let o = ontology();
        let r = requirements(o, "anything", &sc("DE", Funding::Vc)).unwrap();
        assert!(r.iter().any(|r| r.capability == "product_eng"));
        assert!(r
            .iter()
            .any(|r| r.capability == "fundraising" && r.need == 3.0));
        assert!(!r.iter().any(|r| r.capability == "domain_food"));
        let b = requirements(o, "anything", &sc("DE", Funding::Bootstrapped)).unwrap();
        assert!(!b.iter().any(|r| r.capability == "fundraising"));
        let rows = coverage(o, &example(), &r);
        assert_eq!(rows.len(), r.len());
    }

    #[test]
    fn tagged_evidence_counts_and_caps() {
        let o = ontology();
        let g = with_tagged(vec![tagged(
            "x_sales",
            2.0,
            "profile",
            json!(["b2b_sales"]),
        )]);
        let (v, via) = have(o, &g, "b2b_sales");
        assert_eq!(v, 2.0);
        assert_eq!(via, vec!["x_sales"]);
        let g = with_tagged(vec![
            tagged("x_a", 3.0, "profile", json!(["legal"])),
            tagged("x_b", 3.0, "profile", json!(["legal", "pm"])),
        ]);
        let (v, via) = have(o, &g, "legal");
        assert_eq!(v, 3.0); // 3 + 0.75 capped
        assert_eq!(via.len(), 2);
        let g = with_tagged(vec![
            tagged("x_a", 2.0, "profile", json!(["legal"])),
            tagged("x_b", 2.0, "profile", json!(["legal"])),
        ]);
        assert_eq!(have(o, &g, "legal").0, 2.5);
    }

    #[test]
    fn unknown_capability_tags_are_ignored() {
        let o = ontology();
        let g = with_tagged(vec![tagged("x_a", 3.0, "profile", json!(["telepathy"]))]);
        assert_eq!(have(o, &g, "telepathy").0, 0.0);
        assert!(have(o, &g, "telepathy").1.is_empty());
        assert_eq!(have(o, &g, "legal").0, 0.0);
    }

    #[test]
    fn style_and_private_tiers_never_count() {
        let o = ontology();
        let g = with_tagged(vec![
            tagged("x_style", 3.0, "style", json!(["legal"])),
            tagged("x_priv", 3.0, "private", json!(["legal"])),
        ]);
        assert_eq!(have(o, &g, "legal").0, 0.0);
    }

    #[test]
    fn capabilities_lists_ontology() {
        assert_eq!(
            capabilities(ontology()).get("legal").map(String::as_str),
            Some("Legal: contracts, compliance, liability")
        );
    }

    #[test]
    fn coverage_statuses_and_plans() {
        let o = ontology();
        let reqs = requirements(o, "shiftplate", &sc("PL", Funding::Angel)).unwrap();
        assert!(reqs.iter().any(|r| r.capability == "language_pl"));
        assert!(reqs.iter().any(|r| r.capability == "fundraising"));
        let rows = coverage(o, &example(), &reqs);
        let get = |c: &str| rows.iter().find(|r| r.capability == c).unwrap();
        assert_eq!(get("product_eng").status, CoverageStatus::Covered);
        assert_eq!(get("product_eng").plan, Some(PlanMode::You));
        assert_eq!(get("mobile").status, CoverageStatus::Partial);
        assert_eq!(get("legal").plan, Some(PlanMode::Outsource));
        assert_eq!(get("language_pl").status, CoverageStatus::Unknown);
        let us = requirements(o, "shiftplate", &sc("US", Funding::Bootstrapped)).unwrap();
        assert!(us.iter().any(|r| r.capability == "us_presence"));
        // Unknown ideas fall back to `_default`; the error needs a missing `_default`.
        assert!(requirements(o, "nope", &sc("US", Funding::Vc)).is_ok());
        let mut no_default = o.clone();
        no_default.ideas.remove(DEFAULT_IDEA);
        assert_eq!(
            requirements(&no_default, "nope", &sc("US", Funding::Vc)),
            Err(GraphError::UnknownIdea("nope".into()))
        );
    }

    #[test]
    fn founder_fit_in_range_and_sensitive_to_constraints() {
        let o = ontology();
        let g = example();
        let reqs = requirements(o, "shiftplate", &sc("US", Funding::Bootstrapped)).unwrap();
        let fit = founder_fit(&coverage(o, &g, &reqs), &reqs, &g);
        assert!((4.0..8.0).contains(&fit), "fit {fit}");
        let mut resolved = g.clone();
        resolved
            .nodes
            .iter_mut()
            .find(|n| n.id == "c_job")
            .unwrap()
            .status = NodeStatus::Resolved;
        let fit2 = founder_fit(&coverage(o, &resolved, &reqs), &reqs, &resolved);
        assert!((fit2 - fit - 0.3).abs() < 0.11, "{fit} → {fit2}");
    }

    /// One Skill tagged `product_eng` at level 3, nothing else: no constraints, no hours edge (10 h).
    fn one_skill() -> BuilderGraph {
        serde_json::from_value(json!({"userId": "u_example", "version": 1, "edges": [],
            "nodes": [tagged("x_dev", 3.0, "profile", json!(["product_eng"]))]}))
        .unwrap()
    }

    fn want(capability: &str, level: &str, critical: bool) -> IdeaRequirement {
        serde_json::from_value(json!({"capability": capability, "level": level,
            "critical": critical, "reason": "synthetic reason"}))
        .unwrap()
    }

    fn list_a() -> Vec<IdeaRequirement> {
        vec![
            want("product_eng", "proven", true),
            want("design", "working", false),
            want("cloud", "working", false),
        ]
    }

    fn list_b() -> Vec<IdeaRequirement> {
        vec![
            want("b2b_sales", "proven", true),
            want("legal", "strong", true),
            want("product_eng", "working", false),
        ]
    }

    fn fit(list: Option<&[IdeaRequirement]>, funding: Funding) -> f64 {
        let (o, g) = (ontology(), one_skill());
        let reqs = requirements_for(o, "some-idea", &sc("DE", funding), list).unwrap();
        founder_fit(&coverage(o, &g, &reqs), &reqs, &g)
    }

    #[test]
    fn fit_follows_the_ideas_own_list() {
        // A: (2*3 + 0 + 0) / (2*3 + 1 + 1) = 6/8 -> 2 + 8*0.75 = 8.0
        assert_eq!(fit(Some(&list_a()), Funding::Bootstrapped), 8.0);
        // B: (0 + 0 + 1) / (2*3 + 2*2 + 1) = 1/11 -> 2 + 8/11 = 2.73
        assert_eq!(fit(Some(&list_b()), Funding::Bootstrapped), 2.7);
        // none, `_default`: 6 / (6+2+4+4+2+1+1+1+1 = 22) -> 2 + 8*6/22 = 4.18
        assert_eq!(fit(None, Funding::Bootstrapped), 4.2);
    }

    #[test]
    fn no_list_is_the_ontology_list() {
        let o = ontology();
        for idea in ["shiftplate", "some-idea"] {
            let s = sc("US", Funding::Angel);
            assert_eq!(
                requirements_for(o, idea, &s, None).unwrap(),
                requirements(o, idea, &s).unwrap()
            );
        }
    }

    #[test]
    fn levels_map_to_need_and_the_idea_id_is_ignored() {
        let o = ontology();
        let s = sc("PL", Funding::Bootstrapped);
        let list = vec![
            want("ai", "working", false),
            want("data", "strong", true),
            want("legal", "proven", false),
        ];
        let got = requirements_for(o, "shiftplate", &s, Some(&list)).unwrap();
        let got: Vec<_> = got
            .iter()
            .map(|r| (r.capability.as_str(), r.need, r.critical))
            .collect();
        assert_eq!(
            got,
            [
                ("ai", 1.0, false),
                ("data", 2.0, true),
                ("legal", 3.0, false)
            ]
        );
    }

    #[test]
    fn funding_extras_are_appended_unless_listed() {
        let o = ontology();
        let get = |f, list: &[IdeaRequirement]| {
            requirements_for(o, "some-idea", &sc("DE", f), Some(list)).unwrap()
        };
        let extra = get(Funding::Vc, &list_a());
        assert_eq!(extra.len(), 4);
        assert_eq!(
            (extra[3].capability.as_str(), extra[3].need),
            ("fundraising", 3.0)
        );
        assert!(!extra[3].critical);
        assert_eq!(get(Funding::Angel, &list_a())[3].need, 2.0);
        assert_eq!(get(Funding::Grant, &list_a()).len(), 3);
        // A: 6 / (8 + 3) -> 2 + 8*6/11 = 6.36
        assert_eq!(fit(Some(&list_a()), Funding::Vc), 6.4);
        let mut own = list_a();
        own.push(want("fundraising", "working", true));
        let listed = get(Funding::Vc, &own);
        assert_eq!(listed.len(), 4);
        assert_eq!((listed[3].need, listed[3].critical), (1.0, true));
    }

    #[test]
    fn own_list_gets_no_market_extras() {
        let o = ontology();
        for market in ["PL", "US"] {
            let got = requirements_for(
                o,
                "shiftplate",
                &sc(market, Funding::Bootstrapped),
                Some(&list_a()),
            )
            .unwrap();
            let got: Vec<_> = got.iter().map(|r| r.capability.as_str()).collect();
            assert_eq!(got, ["product_eng", "design", "cloud"], "{market}");
        }
    }

    #[test]
    fn listed_fundraising_keeps_its_level_under_every_funding() {
        let o = ontology();
        let mut own = list_a();
        own.push(want("fundraising", "working", false));
        for funding in [
            Funding::Bootstrapped,
            Funding::Angel,
            Funding::Vc,
            Funding::Grant,
        ] {
            let got = requirements_for(o, "some-idea", &sc("DE", funding), Some(&own)).unwrap();
            assert_eq!(got.len(), 4, "{funding:?}");
            assert_eq!(
                (got[3].capability.as_str(), got[3].need),
                ("fundraising", 1.0)
            );
        }
    }

    #[test]
    fn bad_lists_are_refused() {
        let o = ontology();
        let check = |list: Vec<IdeaRequirement>, why: &str| {
            assert_eq!(
                requirements_for(o, "x", &sc("DE", Funding::Vc), Some(&list)),
                Err(GraphError::BadRequirements(why.into()))
            );
        };
        check(list_a()[..2].to_vec(), "needs 3 to 12 requirements");
        let many = contracts_types::CapabilityId::ALL[..13]
            .iter()
            .map(|c| want(c.as_str(), "working", true))
            .collect();
        check(many, "needs 3 to 12 requirements");
        let mut twice = list_a();
        twice.push(twice[1].clone());
        check(twice, "each capability may appear once");
        let soft = list_a()
            .into_iter()
            .map(|r| IdeaRequirement {
                critical: false,
                ..r
            })
            .collect();
        check(soft, "needs at least one critical requirement");
    }

    #[test]
    fn capability_ids_equal_the_ontology_keys() {
        let ids: std::collections::BTreeSet<&str> = contracts_types::CapabilityId::ALL
            .iter()
            .map(|c| c.as_str())
            .collect();
        let keys = ontology().capabilities.keys().map(String::as_str).collect();
        assert_eq!(ids, keys);
    }

    #[test]
    fn agent_context_never_leaks_private_or_identity() {
        let o = ontology();
        let mut g = example();
        // Even if an importer slipped identity props onto a node, they must not surface.
        g.nodes[0]
            .props
            .insert("nationality".into(), json!("Atlantis"));
        g.nodes[0].props.insert("age".into(), json!(99));
        let reqs = requirements(o, "shiftplate", &sc("US", Funding::Bootstrapped)).unwrap();
        let rows = coverage(o, &g, &reqs);
        let ctx = serde_json::to_string(&agent_context(
            &g,
            &rows,
            json!({"ventureCashPerMonthPln": 1150}),
            false,
        ))
        .unwrap();
        assert!(!ctx.contains("9999"), "private value leaked");
        assert!(
            !ctx.contains("Atlantis") && !ctx.contains("99,"),
            "identity leaked: {ctx}"
        );
        assert!(!ctx.contains("p_rhythm"), "style used without consent");
        assert!(ctx.contains("1150"));
        let with_style = serde_json::to_string(&agent_context(&g, &rows, json!({}), true)).unwrap();
        assert!(with_style.contains("p_rhythm"));
    }
}
