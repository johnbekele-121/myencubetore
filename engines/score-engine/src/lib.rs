//! Weighted scorecard, verdict and validated report patching.
//!
//! `services/api` is the only writer of reports; it calls [`apply_patch`] and
//! persists the returned report as version N+1. Everything here is pure.

use std::collections::BTreeSet;

use contracts_types::{Assumption, Dimension, Grounding, Op, Report, ReportPatch};
use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Score at or above which a verdict is "Conditional" rather than "No-go".
pub const CONDITIONAL_FLOOR: f64 = 5.5;
/// Largest absolute change an `adjustScore` op may make.
pub const MAX_ADJUST: f64 = 2.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Verdict {
    Go,
    Conditional,
    NoGo,
    /// Too few dimensions were assessed to judge.
    Incomplete,
}

/// Result of `score.overall`.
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

/// Go at or above the gate, Conditional from 5.5, otherwise No-go.
pub fn verdict(overall: f64, gate: f64) -> Verdict {
    if overall >= gate {
        Verdict::Go
    } else if overall >= CONDITIONAL_FLOOR {
        Verdict::Conditional
    } else {
        Verdict::NoGo
    }
}

/// Overall, verdict and assessed counts in one pass.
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
    pub verdict_after: Verdict,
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
    #[error("adjustScore delta {0} outside ±{MAX_ADJUST}")]
    DeltaOutOfBounds(f64),
    #[error("adjustScore needs evidence")]
    MissingEvidence,
    #[error("finding {0}: {1}")]
    Ungrounded(String, &'static str),
    #[error("finding {0} cites unknown source {1}")]
    UnknownSource(String, u32),
    #[error("duplicate id {0}")]
    Duplicate(String),
    #[error("unknown finding {0}")]
    UnknownFinding(String),
    #[error("unknown assumption {0}")]
    UnknownAssumption(String),
    #[error("thesis must be at least {MIN_THESIS} characters")]
    ThesisTooShort,
}

impl PatchError {
    /// Stable machine code for API responses and `run.error` events.
    pub fn code(&self) -> &'static str {
        match self {
            Self::WrongIdea { .. } => "wrong_idea",
            Self::Stale { .. } => "stale",
            Self::UnknownDimension(_) => "unknown_dimension",
            Self::ScoreOutOfBounds(_) | Self::DeltaOutOfBounds(_) => "out_of_bounds",
            Self::MissingEvidence | Self::Ungrounded(..) | Self::UnknownSource(..) => "ungrounded",
            Self::Duplicate(_) => "duplicate",
            Self::UnknownFinding(_) | Self::UnknownAssumption(_) => "unknown_target",
            Self::ThesisTooShort => "invalid",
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

/// Validate and apply a patch. Ops run in order, so an `addSource` can be
/// cited by a later `addFinding` in the same patch. All-or-nothing: on error
/// the input report is untouched. `createdAt` is copied; the API stamps it.
pub fn apply_patch(report: &Report, patch: &ReportPatch) -> Result<(Report, Diff), PatchError> {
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
    let mut r = report.clone();
    let mut changed = BTreeSet::new();
    let (mut added, mut removed) = (Vec::new(), Vec::new());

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
            } => {
                if !(0.0..=10.0).contains(score) {
                    return Err(PatchError::ScoreOutOfBounds(*score));
                }
                let d = dim_mut(&mut r, dimension)?;
                d.score = *score;
                d.manual = *manual;
                d.assessed = Some(true);
            }
            Op::AdjustScore {
                dimension,
                delta,
                evidence,
            } => {
                if delta.abs() > MAX_ADJUST {
                    return Err(PatchError::DeltaOutOfBounds(*delta));
                }
                if evidence.trim().is_empty() {
                    return Err(PatchError::MissingEvidence);
                }
                let d = dim_mut(&mut r, dimension)?;
                d.score = (d.score + delta).clamp(0.0, 10.0);
                d.assessed = Some(true);
            }
            Op::SetScenario { scenario } => r.scenario = scenario.clone(),
            Op::AddSource { source } => {
                if r.sources.iter().any(|s| s.id == source.id) {
                    return Err(PatchError::Duplicate(format!("source:{}", source.id)));
                }
                r.sources.push(source.clone());
            }
        }
    }

    for (a, b) in report.dimensions.iter().zip(&r.dimensions) {
        if (a.score - b.score).abs() > f64::EPSILON || is_assessed(a) != is_assessed(b) {
            changed.insert(a.key.clone());
        }
    }
    r.version = report.version + 1;
    let after_sum = summarize(&r.dimensions, r.gate);
    let after = after_sum.overall;
    let diff = Diff {
        changed_dims: changed.into_iter().collect(),
        overall_before: overall(&report.dimensions),
        overall_after: after,
        verdict_after: after_sum.verdict,
        added_findings: added,
        removed_findings: removed,
    };
    Ok((r, diff))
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
