//! Weighted scorecard, verdict, assessment and validated report patching.
//!
//! `services/api` is the only writer of reports; it calls [`apply_patch_full`]
//! and persists the returned report as version N+1. Everything here is pure.
//! The scoring model itself lives in [`model`], [`confidence`] and [`assess`].

pub mod assess;
pub mod confidence;
pub mod model;

use std::collections::BTreeSet;

use contracts_types::{
    check_fit_requirements, Assessment, Assumption, AuthorKind, ConfidenceLevel, Dimension,
    Finding, Grounding, Op, Report, ReportPatch, Verdict,
};
use serde::{Deserialize, Serialize};
use thiserror::Error;

pub use assess::{assess, ModelError};

/// Score at or above which a verdict is "Conditional" rather than "No-go" (model 1).
pub const CONDITIONAL_FLOOR: f64 = 5.5;
/// Largest absolute change an `adjustScore` op may make.
pub const MAX_ADJUST: f64 = 2.0;
/// Shortest persona rationale, after trim, under model 2.
pub const MIN_RATIONALE: usize = 20;
/// Most evidence ids a score op may carry.
pub const MAX_EVIDENCE_IDS: usize = 12;

/// Result of `score.overall`. The legacy op never emits `needs-evidence`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverallOutput {
    pub overall: f64,
    pub verdict: Verdict,
    pub assessed: usize,
    pub total: usize,
}

/// A dimension counts once a persona or the founder scored it; reports
/// written before the flag existed (`None`) count as assessed.
pub fn is_assessed(d: &Dimension) -> bool {
    d.assessed.unwrap_or(true)
}

/// Weighted mean of assessed dimension scores. Nothing assessed or zero
/// total weight yields 0.
pub fn overall(dims: &[Dimension]) -> f64 {
    let (num, den) = dims
        .iter()
        .filter(|d| is_assessed(d))
        .fold((0.0, 0.0), |(n, d), x| {
            (n + x.score * x.weight, d + x.weight)
        });
    if den > 0.0 {
        num / den
    } else {
        0.0
    }
}

/// Minimum assessed dimensions for a verdict: ceil(total * 3 / 4).
pub fn min_assessed(total: usize) -> usize {
    (total * 3).div_ceil(4)
}

/// Legacy verdict: Go at or above the gate, Conditional from 5.5, otherwise No-go.
pub fn verdict(overall: f64, gate: f64) -> Verdict {
    if overall >= gate {
        Verdict::Go
    } else if overall >= CONDITIONAL_FLOOR {
        Verdict::Conditional
    } else {
        Verdict::NoGo
    }
}

/// Overall, legacy verdict and assessed counts in one pass.
pub fn summarize(dims: &[Dimension], gate: f64) -> OverallOutput {
    let total = dims.len();
    let assessed = dims.iter().filter(|d| is_assessed(d)).count();
    let o = overall(dims);
    let v = if assessed < min_assessed(total) {
        Verdict::Incomplete
    } else {
        verdict(o, gate)
    };
    OverallOutput {
        overall: o,
        verdict: v,
        assessed,
        total,
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Diff {
    pub changed_dims: Vec<String>,
    pub overall_before: f64,
    pub overall_after: f64,
    pub verdict_before: Verdict,
    pub verdict_after: Verdict,
    pub confidence_before: ConfidenceLevel,
    pub confidence_after: ConfidenceLevel,
    pub added_findings: Vec<String>,
    pub removed_findings: Vec<String>,
}

const MIN_THESIS: usize = 10;

#[derive(Debug, Error, PartialEq)]
pub enum PatchError {
    #[error("patch targets idea {got}, report is {expected}")]
    WrongIdea { expected: String, got: String },
    #[error("stale patch: base version {base}, report is at {current}")]
    Stale { base: u32, current: u32 },
    #[error("unknown dimension {0}")]
    UnknownDimension(String),
    #[error("score {0} outside 0..=10")]
    ScoreOutOfBounds(f64),
    #[error("persona score {0} must be an integer 1..=10")]
    ScoreNotInteger(f64),
    #[error("adjustScore delta {0} outside ±{MAX_ADJUST}")]
    DeltaOutOfBounds(f64),
    #[error("adjustScore delta {0} must be a non-zero integer")]
    DeltaNotInteger(f64),
    #[error("score op needs evidence (evidence ids; text only for legacy adjustScore)")]
    MissingEvidence,
    #[error("{op} {dimension}: {reason}")]
    InvalidScoreOp {
        op: &'static str,
        dimension: String,
        reason: &'static str,
    },
    #[error("{dimension}: evidence id {id} is not a finding")]
    UnknownEvidenceId { dimension: String, id: String },
    #[error("{dimension}: evidence id {id} is a finding on another dimension")]
    EvidenceOnOtherDimension { dimension: String, id: String },
    #[error("finding {0}: {1}")]
    Ungrounded(String, &'static str),
    #[error("finding {0} cites unknown source {1}")]
    UnknownSource(String, u32),
    #[error(transparent)]
    Model(#[from] ModelError),
    #[error("duplicate id {0}")]
    Duplicate(String),
    #[error("unknown finding {0}")]
    UnknownFinding(String),
    #[error("unknown assumption {0}")]
    UnknownAssumption(String),
    #[error("thesis must be at least {MIN_THESIS} characters")]
    ThesisTooShort,
    #[error("setFitRequirements: {0}")]
    BadRequirements(&'static str),
}

impl PatchError {
    /// Stable machine code for API responses and `run.error` events.
    pub fn code(&self) -> &'static str {
        match self {
            Self::WrongIdea { .. } => "wrong_idea",
            Self::Stale { .. } => "stale",
            Self::UnknownDimension(_) => "unknown_dimension",
            Self::ScoreOutOfBounds(_)
            | Self::ScoreNotInteger(_)
            | Self::DeltaOutOfBounds(_)
            | Self::DeltaNotInteger(_) => "out_of_bounds",
            Self::MissingEvidence
            | Self::Ungrounded(..)
            | Self::UnknownSource(..)
            | Self::EvidenceOnOtherDimension { .. } => "ungrounded",
            Self::Duplicate(_) => "duplicate",
            Self::UnknownFinding(_)
            | Self::UnknownAssumption(_)
            | Self::UnknownEvidenceId { .. } => "unknown_target",
            Self::ThesisTooShort | Self::InvalidScoreOp { .. } | Self::Model(_) => "invalid",
            Self::BadRequirements(_) => "bad_requirements",
        }
    }
}

fn check_grounding(id: &str, g: &Grounding, report: &Report) -> Result<(), PatchError> {
    match g {
        Grounding::Cited { source_ids } => {
            if source_ids.is_empty() {
                return Err(PatchError::Ungrounded(
                    id.into(),
                    "cited without source ids",
                ));
            }
            for s in source_ids {
                if !report.sources.iter().any(|x| x.id == *s) {
                    return Err(PatchError::UnknownSource(id.into(), *s));
                }
            }
        }
        Grounding::Graph { node_ids } if node_ids.is_empty() => {
            return Err(PatchError::Ungrounded(id.into(), "graph without node ids"));
        }
        Grounding::Estimate { method } if method.trim().len() < 3 => {
            return Err(PatchError::Ungrounded(id.into(), "estimate without method"));
        }
        _ => {}
    }
    Ok(())
}

fn dim_mut<'a>(r: &'a mut Report, key: &str) -> Result<&'a mut Dimension, PatchError> {
    r.dimensions
        .iter_mut()
        .find(|d| d.key == key)
        .ok_or_else(|| PatchError::UnknownDimension(key.into()))
}

fn is_whole(x: f64) -> bool {
    x.is_finite() && x.fract() == 0.0
}

/// Score-op fields shared by `setScore` and `adjustScore`.
struct ScoreMeta<'a> {
    op: &'static str,
    dimension: &'a str,
    rationale: &'a Option<String>,
    evidence_ids: &'a Option<Vec<String>>,
    would_change: &'a Option<String>,
}

fn invalid(m: &ScoreMeta, reason: &'static str) -> PatchError {
    PatchError::InvalidScoreOp {
        op: m.op,
        dimension: m.dimension.to_string(),
        reason,
    }
}

/// Rules that depend on author and model but not on the final report.
/// `strict` is true for persona authors under model 2.
fn check_meta(m: &ScoreMeta, strict: bool) -> Result<(), PatchError> {
    if let Some(ids) = m.evidence_ids {
        if ids.len() > MAX_EVIDENCE_IDS {
            return Err(invalid(m, "more than 12 evidence ids"));
        }
        let distinct: BTreeSet<&String> = ids.iter().collect();
        if distinct.len() != ids.len() {
            return Err(invalid(m, "duplicate evidence ids"));
        }
    }
    if strict {
        let long_enough = m
            .rationale
            .as_deref()
            .is_some_and(|r| r.trim().chars().count() >= MIN_RATIONALE);
        if !long_enough {
            return Err(invalid(m, "rationale needs at least 20 characters"));
        }
        if m.evidence_ids.as_ref().is_none_or(Vec::is_empty) {
            return Err(PatchError::MissingEvidence);
        }
    }
    Ok(())
}

/// Evidence ids must name findings on the scored dimension, in the report
/// after every op ran (a finding added later in the same patch counts).
fn check_evidence_ids(r: &Report, dimension: &str, ids: &[String]) -> Result<(), PatchError> {
    for id in ids {
        match r.findings.iter().find(|f| &f.id == id) {
            None => {
                return Err(PatchError::UnknownEvidenceId {
                    dimension: dimension.into(),
                    id: id.clone(),
                })
            }
            Some(f) if f.dimension.as_deref() != Some(dimension) => {
                return Err(PatchError::EvidenceOnOtherDimension {
                    dimension: dimension.into(),
                    id: id.clone(),
                })
            }
            Some(_) => {}
        }
    }
    Ok(())
}

/// Replace rationale, evidence ids and would-change; absent values clear them.
fn set_meta(d: &mut Dimension, m: &ScoreMeta) {
    d.rationale = m.rationale.clone();
    d.evidence_ids = m.evidence_ids.clone();
    d.would_change = m.would_change.clone();
}

/// Evidence ids after an `adjustScore` on a model-2 report: the op's ids first,
/// then the existing ones, no duplicates. Over [`MAX_EVIDENCE_IDS`] all op ids
/// stay and existing ids fill the rest, those that count toward confidence
/// first: cited grounding or an accepted founder answer (the predicate of
/// `score.assess`). Kept ids stay in their original order.
fn merge_evidence_ids(findings: &[Finding], new: &[String], existing: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for id in new {
        if !out.contains(id) {
            out.push(id.clone());
        }
    }
    let mut rest: Vec<&String> = Vec::new();
    for id in existing {
        if !out.contains(id) && !rest.contains(&id) {
            rest.push(id);
        }
    }
    let room = MAX_EVIDENCE_IDS.saturating_sub(out.len());
    let counts = |id: &String| {
        findings.iter().any(|f| {
            &f.id == id
                && (matches!(f.grounding, Grounding::Cited { .. })
                    || assess::accepted_answer(f).is_some())
        })
    };
    let mut keep: Vec<bool> = vec![false; rest.len()];
    let mut left = room;
    for pass_counted in [true, false] {
        for (i, id) in rest.iter().enumerate() {
            if left > 0 && !keep[i] && counts(id) == pass_counted {
                keep[i] = true;
                left -= 1;
            }
        }
    }
    out.extend(
        rest.into_iter()
            .zip(keep)
            .filter(|(_, k)| *k)
            .map(|(id, _)| id.clone()),
    );
    out
}

/// Validate and apply a patch. Ops run in order, so an `addSource` can be
/// cited by a later `addFinding` in the same patch. All-or-nothing: on error
/// the input report is untouched. `createdAt` is copied; the API stamps it.
pub fn apply_patch(report: &Report, patch: &ReportPatch) -> Result<(Report, Diff), PatchError> {
    apply_patch_full(report, patch).map(|(r, d, _)| (r, d))
}

/// [`apply_patch`] plus the assessment of the patched report.
pub fn apply_patch_full(
    report: &Report,
    patch: &ReportPatch,
) -> Result<(Report, Diff, Assessment), PatchError> {
    if patch.idea_id != report.idea_id {
        return Err(PatchError::WrongIdea {
            expected: report.idea_id.clone(),
            got: patch.idea_id.clone(),
        });
    }
    if patch.base_version != report.version {
        return Err(PatchError::Stale {
            base: patch.base_version,
            current: report.version,
        });
    }
    assess(report)?;
    let strict = report.scoring_model == Some(2) && patch.author.kind == AuthorKind::Persona;
    let model2 = report.scoring_model == Some(2);
    let mut r = report.clone();
    let mut changed = BTreeSet::new();
    let (mut added, mut removed) = (Vec::new(), Vec::new());
    // Evidence ids to resolve once every op has run.
    let mut pending: Vec<(String, Vec<String>)> = Vec::new();

    for op in &patch.ops {
        match op {
            Op::AddFinding { finding } => {
                if r.findings.iter().any(|f| f.id == finding.id) {
                    return Err(PatchError::Duplicate(finding.id.clone()));
                }
                if let Some(d) = &finding.dimension {
                    if !r.dimensions.iter().any(|x| &x.key == d) {
                        return Err(PatchError::UnknownDimension(d.clone()));
                    }
                }
                check_grounding(&finding.id, &finding.grounding, &r)?;
                added.push(finding.id.clone());
                r.findings.push(finding.clone());
            }
            Op::RemoveFinding { finding_id } => {
                let before = r.findings.len();
                r.findings.retain(|f| &f.id != finding_id);
                if r.findings.len() == before {
                    return Err(PatchError::UnknownFinding(finding_id.clone()));
                }
                removed.push(finding_id.clone());
            }
            Op::SetAssumption {
                assumption_id,
                status,
                text,
            } => {
                if let Some(a) = r.assumptions.iter_mut().find(|a| &a.id == assumption_id) {
                    a.status = *status;
                    if let Some(t) = text {
                        a.text = t.clone();
                    }
                } else {
                    // Creating needs text; reported as an unknown target.
                    let t = text
                        .clone()
                        .ok_or_else(|| PatchError::UnknownAssumption(assumption_id.clone()))?;
                    r.assumptions.push(Assumption {
                        id: assumption_id.clone(),
                        text: t,
                        status: *status,
                        tested_by: Vec::new(),
                    });
                }
            }
            Op::SetThesis { thesis } => {
                if thesis.trim().chars().count() < MIN_THESIS {
                    return Err(PatchError::ThesisTooShort);
                }
                r.thesis = thesis.clone();
            }
            Op::SetScore {
                dimension,
                score,
                manual,
                rationale,
                evidence_ids,
                would_change,
            } => {
                if !(0.0..=10.0).contains(score) {
                    return Err(PatchError::ScoreOutOfBounds(*score));
                }
                let m = ScoreMeta {
                    op: "setScore",
                    dimension,
                    rationale,
                    evidence_ids,
                    would_change,
                };
                if strict {
                    if !is_whole(*score) || *score < 1.0 {
                        return Err(PatchError::ScoreNotInteger(*score));
                    }
                    if *manual {
                        return Err(invalid(&m, "personas cannot set manual scores"));
                    }
                }
                check_meta(&m, strict)?;
                let d = dim_mut(&mut r, dimension)?;
                d.score = *score;
                d.manual = *manual;
                d.assessed = Some(true);
                set_meta(d, &m);
                if let Some(ids) = evidence_ids.as_ref().filter(|i| !i.is_empty()) {
                    pending.push((dimension.clone(), ids.clone()));
                }
            }
            Op::AdjustScore {
                dimension,
                delta,
                evidence,
                rationale,
                evidence_ids,
                would_change,
            } => {
                if delta.abs() > MAX_ADJUST {
                    return Err(PatchError::DeltaOutOfBounds(*delta));
                }
                let m = ScoreMeta {
                    op: "adjustScore",
                    dimension,
                    rationale,
                    evidence_ids,
                    would_change,
                };
                if strict && (!is_whole(*delta) || *delta == 0.0) {
                    return Err(PatchError::DeltaNotInteger(*delta));
                }
                check_meta(&m, strict)?;
                let has_ids = evidence_ids.as_ref().is_some_and(|i| !i.is_empty());
                let has_text = evidence.as_deref().is_some_and(|e| !e.trim().is_empty());
                if !model2 && !has_text && !has_ids {
                    return Err(PatchError::MissingEvidence);
                }
                let merged_ids = if model2 {
                    let existing = r
                        .dimensions
                        .iter()
                        .find(|d| d.key == *dimension)
                        .and_then(|d| d.evidence_ids.clone())
                        .unwrap_or_default();
                    let merged = merge_evidence_ids(
                        &r.findings,
                        evidence_ids.as_deref().unwrap_or_default(),
                        &existing,
                    );
                    Some(merged).filter(|v| !v.is_empty())
                } else {
                    None
                };
                let d = dim_mut(&mut r, dimension)?;
                if strict && !is_assessed(d) {
                    return Err(invalid(&m, "dimension has no score to adjust"));
                }
                if strict && (d.manual || !is_whole(d.score)) {
                    return Err(invalid(
                        &m,
                        "the score was set by the founder and stands; it cannot be adjusted",
                    ));
                }
                let floor = if strict { 1.0 } else { 0.0 };
                d.score = (d.score + delta).clamp(floor, 10.0);
                d.assessed = Some(true);
                if model2 {
                    // An adjustment adds evidence; it never drops what was counted.
                    d.rationale = rationale.clone();
                    d.would_change = would_change.clone();
                    d.evidence_ids = merged_ids;
                } else {
                    set_meta(d, &m);
                }
                if has_ids {
                    if let Some(ids) = evidence_ids {
                        pending.push((dimension.clone(), ids.clone()));
                    }
                }
            }
            Op::SetScenario { scenario } => r.scenario = scenario.clone(),
            Op::SetFitRequirements { requirements } => {
                check_fit_requirements(requirements).map_err(PatchError::BadRequirements)?;
                r.fit_requirements = Some(requirements.clone());
            }
            Op::AddSource { source } => {
                if r.sources.iter().any(|s| s.id == source.id) {
                    return Err(PatchError::Duplicate(format!("source:{}", source.id)));
                }
                r.sources.push(source.clone());
            }
        }
    }
    for (dimension, ids) in &pending {
        check_evidence_ids(&r, dimension, ids)?;
    }

    for (a, b) in report.dimensions.iter().zip(&r.dimensions) {
        if (a.score - b.score).abs() > f64::EPSILON || is_assessed(a) != is_assessed(b) {
            changed.insert(a.key.clone());
        }
    }
    r.version = report.version + 1;
    let (before, after) = (assess(report)?, assess(&r)?);
    let diff = Diff {
        changed_dims: changed.into_iter().collect(),
        overall_before: before.overall,
        overall_after: after.overall,
        verdict_before: before.verdict,
        verdict_after: after.verdict,
        confidence_before: before.confidence,
        confidence_after: after.confidence,
        added_findings: added,
        removed_findings: removed,
    };
    Ok((r, diff, after))
}

#[cfg(test)]
mod tests {
    use super::*;
    use contracts_types::*;
    use serde_json::json;

    /// ShiftPlate scorecard from the prototype (US, bootstrapped, founder fit 5.9).
    pub fn shiftplate() -> Report {
        serde_json::from_value(json!({
            "ideaId": "shiftplate", "version": 1,
            "scenario": {"market": "US", "funding": "bootstrapped"},
            "thesis": "Hospital canteens sell end-of-shift surplus to night-shift staff.",
            "dimensions": [
                {"key":"problem","label":"Problem severity","weight":1.0,"score":7.0,"owner":"customer"},
                {"key":"market","label":"Market size","weight":1.0,"score":6.0,"owner":"market"},
                {"key":"customer","label":"Customer pull","weight":1.0,"score":7.0,"owner":"customer"},
                {"key":"competition","label":"Competition","weight":1.25,"score":6.5,"owner":"intel"},
                {"key":"economics","label":"Unit economics","weight":1.5,"score":6.0,"owner":"cfo"},
                {"key":"regulatory","label":"Regulatory risk","weight":1.0,"score":5.5,"owner":"compliance"},
                {"key":"feasibility","label":"Feasibility","weight":0.75,"score":8.0,"owner":"tech"},
                {"key":"gtm","label":"Go-to-market","weight":1.25,"score":5.5,"owner":"bizdev"},
                {"key":"founder","label":"Founder fit","weight":1.0,"score":5.9,"owner":"founder"}
            ],
            "findings": [{"id":"finding:intel:0","persona":"intel","text":"No closed-loop player found.",
                          "grounding":{"kind":"estimate","method":"search negative"}}],
            "assumptions": [{"id":"A4","text":"Liability sits with the operator","status":"open"}],
            "sources": [{"id":5,"title":"Emerson Act","publisher":"Cornell LII","kind":"statute","url":"https://www.law.cornell.edu/uscode/text/42/1791"}],
            "createdAt": "2026-12-22T10:00:00Z"
        }))
        .unwrap()
    }

    fn patch(ops: serde_json::Value) -> ReportPatch {
        serde_json::from_value(json!({"ideaId":"shiftplate","baseVersion":1,
            "author":{"kind":"persona","id":"compliance"},"reason":"test","ops":ops}))
        .unwrap()
    }

    #[test]
    fn set_fit_requirements_replaces_the_list_and_validates_it() {
        let want = |c: &str, crit: bool| json!({"capability":c,"level":"strong","critical":crit,"reason":"synthetic"});
        let set = |items: Vec<serde_json::Value>| {
            patch(json!([{"op":"setFitRequirements","requirements":items}]))
        };
        let list = vec![want("legal", true), want("ops", false), want("ai", false)];
        let before = shiftplate();
        assert!(serde_json::to_value(&before)
            .unwrap()
            .get("fitRequirements")
            .is_none());
        let (r, d) = apply_patch(&before, &set(list.clone())).unwrap();
        assert_eq!(
            serde_json::to_value(&r).unwrap()["fitRequirements"],
            json!(list)
        );
        assert!(d.changed_dims.is_empty());
        assert_eq!(d.overall_before, d.overall_after);
        let mut next = set(vec![
            want("pm", true),
            want("data", false),
            want("cloud", false),
        ]);
        next.base_version = 2;
        let (r2, _) = apply_patch(&r, &next).unwrap();
        assert_eq!(r2.fit_requirements.unwrap().len(), 3);
        for bad in [
            vec![want("legal", true), want("ops", false)],
            vec![want("legal", true), want("legal", false), want("ai", false)],
            vec![want("legal", false), want("ops", false), want("ai", false)],
        ] {
            let e = apply_patch(&before, &set(bad)).unwrap_err();
            assert_eq!(e.code(), "bad_requirements", "{e}");
        }
    }

    #[test]
    fn overall_matches_prototype() {
        let o = overall(&shiftplate().dimensions);
        assert!((o - 6.3).abs() < 0.01, "got {o}");
        assert_eq!(verdict(o, 6.5), Verdict::Conditional);
        assert_eq!(verdict(6.5, 6.5), Verdict::Go);
        assert_eq!(verdict(5.49, 6.5), Verdict::NoGo);
        assert_eq!(overall(&[]), 0.0);
    }

    #[test]
    fn adjust_and_diff() {
        let (r, d) = apply_patch(
            &shiftplate(),
            &patch(json!([{"op":"adjustScore","dimension":"regulatory","delta":0.6,"evidence":"Q&A q4"}])),
        )
        .unwrap();
        assert_eq!(r.version, 2);
        assert_eq!(d.changed_dims, vec!["regulatory"]);
        assert!(d.overall_after > d.overall_before);
    }

    #[test]
    fn source_then_cited_finding_in_one_patch() {
        let (r, d) = apply_patch(&shiftplate(), &patch(json!([
            {"op":"addSource","source":{"id":30,"title":"t","publisher":"p","kind":"docs","url":"https://x.dev"}},
            {"op":"addFinding","finding":{"id":"finding:cfo:1","persona":"cfo","text":"Fee confirmed",
                "grounding":{"kind":"cited","sourceIds":[30]}}}
        ])))
        .unwrap();
        assert_eq!(r.findings.len(), 2);
        assert_eq!(d.added_findings, vec!["finding:cfo:1"]);
    }

    #[test]
    fn rejections() {
        let base = shiftplate();
        let cases = [
            (
                json!([{"op":"setScore","dimension":"nope","score":5}]),
                "unknown_dimension",
            ),
            (
                json!([{"op":"setScore","dimension":"gtm","score":11}]),
                "out_of_bounds",
            ),
            (
                json!([{"op":"adjustScore","dimension":"gtm","delta":2.5,"evidence":"x"}]),
                "out_of_bounds",
            ),
            (
                json!([{"op":"adjustScore","dimension":"gtm","delta":1,"evidence":" "}]),
                "ungrounded",
            ),
            (
                json!([{"op":"addFinding","finding":{"id":"f","persona":"cfo","text":"abc","grounding":{"kind":"cited","sourceIds":[99]}}}]),
                "ungrounded",
            ),
            (
                json!([{"op":"addFinding","finding":{"id":"f","persona":"cfo","text":"abc","grounding":{"kind":"estimate","method":"x"}}}]),
                "ungrounded",
            ),
            (
                json!([{"op":"addFinding","finding":{"id":"finding:intel:0","persona":"cfo","text":"abc","grounding":{"kind":"graph","nodeIds":["n"]}}}]),
                "duplicate",
            ),
            (
                json!([{"op":"removeFinding","findingId":"ghost"}]),
                "unknown_target",
            ),
            (
                json!([{"op":"setAssumption","assumptionId":"A9","status":"pass"}]),
                "unknown_target",
            ),
        ];
        for (ops, code) in cases {
            let e = apply_patch(&base, &patch(ops.clone())).unwrap_err();
            assert_eq!(e.code(), code, "ops {ops}");
        }
        let mut stale = patch(json!([{"op":"setAssumption","assumptionId":"A4","status":"pass"}]));
        stale.base_version = 0;
        assert_eq!(apply_patch(&base, &stale).unwrap_err().code(), "stale");
    }

    #[test]
    fn assumption_create_update_and_thesis() {
        let base = shiftplate();
        let (r, d) = apply_patch(
            &base,
            &patch(json!([
                {"op":"setAssumption","assumptionId":"A4","status":"pass","text":"Reworded"},
                {"op":"setAssumption","assumptionId":"A5","status":"open","text":"New one"},
                {"op":"setThesis","thesis":"A brand new thesis."}
            ])),
        )
        .unwrap();
        assert_eq!(r.assumptions.len(), base.assumptions.len() + 1);
        assert_eq!(r.assumptions[0].text, "Reworded");
        assert_eq!(r.assumptions[0].status, AssumptionStatus::Pass);
        assert_eq!(r.assumptions.last().unwrap().id, "A5");
        assert_eq!(r.thesis, "A brand new thesis.");
        assert!(d.changed_dims.is_empty());
        assert_eq!(d.overall_before, d.overall_after);

        // status-only update keeps text
        let (r, _) = apply_patch(
            &base,
            &patch(json!([{"op":"setAssumption","assumptionId":"A4","status":"fail"}])),
        )
        .unwrap();
        assert_eq!(r.assumptions[0].text, base.assumptions[0].text);

        let e = apply_patch(
            &base,
            &patch(json!([{"op":"setAssumption","assumptionId":"A5","status":"open"}])),
        )
        .unwrap_err();
        assert_eq!(e.code(), "unknown_target");
        let e =
            apply_patch(&base, &patch(json!([{"op":"setThesis","thesis":"short"}]))).unwrap_err();
        assert_eq!(e, PatchError::ThesisTooShort);
        assert_eq!(e.code(), "invalid");
    }

    /// Property: adjustScore never leaves 0..=10 and overall stays inside the min/max dimension score.
    #[test]
    fn property_bounds_hold() {
        let base = shiftplate();
        let mut seed: u64 = 42;
        for _ in 0..500 {
            seed = seed
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            let delta = ((seed >> 33) % 401) as f64 / 100.0 - 2.0;
            let key = &base.dimensions[(seed % base.dimensions.len() as u64) as usize].key;
            let (r, d) = apply_patch(
                &base,
                &patch(json!([
                {"op":"adjustScore","dimension":key,"delta":delta,"evidence":"prop"}])),
            )
            .unwrap();
            let (lo, hi) = r.dimensions.iter().fold((10.0f64, 0.0f64), |(l, h), x| {
                (l.min(x.score), h.max(x.score))
            });
            assert!(r.dimensions.iter().all(|x| (0.0..=10.0).contains(&x.score)));
            assert!(d.overall_after >= lo - 1e-9 && d.overall_after <= hi + 1e-9);
        }
    }

    fn with_assessed(unassessed: &[&str]) -> Report {
        let mut r = shiftplate();
        for d in &mut r.dimensions {
            d.assessed = Some(!unassessed.contains(&d.key.as_str()));
        }
        r
    }

    #[test]
    fn legacy_report_without_flags_counts_everything() {
        let r = shiftplate();
        assert!(r.dimensions.iter().all(|d| d.assessed.is_none()));
        let s = summarize(&r.dimensions, 6.5);
        assert!((s.overall - 61.4 / 9.75).abs() < 1e-9);
        assert_eq!((s.assessed, s.total), (9, 9));
        assert_eq!(s.verdict, Verdict::Conditional);
    }

    #[test]
    fn explicit_true_equals_absent() {
        let all = with_assessed(&[]);
        assert_eq!(overall(&all.dimensions), overall(&shiftplate().dimensions));
    }

    #[test]
    fn seven_of_nine_gives_a_verdict_over_the_seven() {
        let r = with_assessed(&["founder", "gtm"]);
        let s = summarize(&r.dimensions, 6.5);
        assert!((s.overall - 48.625 / 7.5).abs() < 1e-9);
        assert_eq!((s.assessed, s.total), (7, 9));
        assert_eq!(s.verdict, Verdict::Conditional);
        assert_eq!(summarize(&r.dimensions, 6.4).verdict, Verdict::Go);
        assert_eq!(summarize(&r.dimensions, 6.5).verdict, Verdict::Conditional);
    }

    #[test]
    fn six_of_nine_is_incomplete_whatever_the_score() {
        let r = with_assessed(&["founder", "gtm", "regulatory"]);
        let s = summarize(&r.dimensions, 0.0);
        assert_eq!((s.assessed, s.total), (6, 9));
        assert_eq!(s.verdict, Verdict::Incomplete);
        // (61.4 - 5.9 - 6.875 - 5.5) / (9.75 - 1 - 1.25 - 1)
        assert!((s.overall - 43.125 / 6.5).abs() < 1e-9);
    }

    #[test]
    fn none_assessed_is_zero_and_incomplete() {
        let keys: Vec<String> = shiftplate()
            .dimensions
            .iter()
            .map(|d| d.key.clone())
            .collect();
        let refs: Vec<&str> = keys.iter().map(String::as_str).collect();
        let r = with_assessed(&refs);
        let s = summarize(&r.dimensions, 6.5);
        assert_eq!(s.overall, 0.0);
        assert_eq!((s.assessed, s.total), (0, 9));
        assert_eq!(s.verdict, Verdict::Incomplete);
    }

    #[test]
    fn min_assessed_thresholds() {
        assert_eq!(min_assessed(9), 7);
        assert_eq!(min_assessed(8), 6);
        assert_eq!(min_assessed(4), 3);
        assert_eq!(min_assessed(1), 1);
        assert_eq!(min_assessed(0), 0);
    }

    #[test]
    fn empty_dimension_list_is_not_incomplete() {
        let s = summarize(&[], 6.5);
        assert_eq!((s.overall, s.assessed, s.total), (0.0, 0, 0));
        assert_eq!(s.verdict, Verdict::NoGo);
    }

    #[test]
    fn verdict_serializes_kebab_case() {
        assert_eq!(
            serde_json::to_value(Verdict::Incomplete).unwrap(),
            json!("incomplete")
        );
        assert_eq!(serde_json::to_value(Verdict::NoGo).unwrap(), json!("no-go"));
    }

    #[test]
    fn set_score_flips_assessed() {
        let r = with_assessed(&["founder", "gtm", "regulatory"]);
        assert_eq!(summarize(&r.dimensions, 6.5).verdict, Verdict::Incomplete);
        let p = patch(json!([{"op":"setScore","dimension":"gtm","score":6.0,"manual":false}]));
        let (r2, d) = apply_patch(&r, &p).unwrap();
        let get = |k: &str| r2.dimensions.iter().find(|d| d.key == k).unwrap().assessed;
        assert_eq!(get("gtm"), Some(true));
        assert_eq!(get("founder"), Some(false));
        assert_eq!(get("regulatory"), Some(false));
        assert!(d.changed_dims.contains(&"gtm".to_string()));
        // 7 of 9 now: (43.125 + 6 * 1.25) / 7.75 = 6.532
        assert_eq!(d.verdict_after, Verdict::Go);
    }

    #[test]
    fn adjust_score_flips_assessed_and_other_ops_do_not() {
        let r = with_assessed(&["founder"]);
        let p = patch(json!([
            {"op":"setThesis","thesis":"A new thesis that is long enough."}
        ]));
        let (r1, _) = apply_patch(&r, &p).unwrap();
        let f = |r: &Report| {
            r.dimensions
                .iter()
                .find(|d| d.key == "founder")
                .unwrap()
                .assessed
        };
        assert_eq!(f(&r1), Some(false));
        let mut p = patch(
            json!([{"op":"adjustScore","dimension":"founder","delta":0.5,"evidence":"interview"}]),
        );
        p.base_version = r1.version;
        let (r2, _) = apply_patch(&r1, &p).unwrap();
        assert_eq!(f(&r2), Some(true));
    }

    #[test]
    fn legacy_dimension_gets_flag_on_score_op() {
        let r = shiftplate();
        let p = patch(json!([{"op":"setScore","dimension":"gtm","score":6.0,"manual":true}]));
        let (r2, _) = apply_patch(&r, &p).unwrap();
        let g = |r: &Report, k: &str| r.dimensions.iter().find(|d| d.key == k).unwrap().assessed;
        assert_eq!(g(&r2, "gtm"), Some(true));
        assert_eq!(g(&r2, "market"), None);
    }
}
