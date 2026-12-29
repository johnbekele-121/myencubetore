//! `score.assess`: overall, confidence, dealbreakers and the verdict.
//!
//! Model 1 (reports without `scoringModel`) is the legacy flat scorecard:
//! stored weights, legacy verdict, no dealbreakers, confidence informational.
//! Model 2 uses the lens weight table and the verdict decision table of
//! ADR-0002.

use std::collections::BTreeSet;

use contracts_types::{
    Assessment, ConfidenceLevel, Dealbreaker, Dimension, DimensionAssessment, Finding,
    FindingAnswer, FindingAnswerVerdict, Grounding, Reason, ReasonCode, Report, Verdict,
};

use crate::confidence::{self, CitedSource, EvidenceInput};
use crate::model::{
    self, CONFIDENCE_RULES, DEALBREAKER_MAX_SCORE, DEALBREAKER_MIN_CONFIDENCE, NO_GO_MARGIN,
    TOLERANCE,
};
use crate::{is_assessed, min_assessed, summarize};

/// A `scoringModel` other than 2 (the only value the schema allows).
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
#[error("unsupported scoringModel {0}; only 2 is defined (absent means the legacy model)")]
pub struct ModelError(pub u8);

impl ModelError {
    /// Stable machine code, shared with patch errors.
    pub fn code(&self) -> &'static str {
        "invalid"
    }
}

/// Scoring model of a report: absent is the legacy model 1, 2 is model 2,
/// any other value is an error.
pub fn model_of(report: &Report) -> Result<u8, ModelError> {
    match report.scoring_model {
        None => Ok(1),
        Some(2) => Ok(2),
        Some(n) => Err(ModelError(n)),
    }
}

/// Rubric band 1..=5 of a score: floored, clamped to 1..=10, two per band.
pub fn band(score: f64) -> u8 {
    let floored = score.floor().clamp(1.0, 10.0);
    // floored is in 1.0..=10.0, so the cast is exact.
    (floored as u8).div_ceil(2)
}

/// The accepted founder answer a finding records, if any. The one definition
/// of "counts as an accepted answer": confidence and the evidence merge of
/// `adjustScore` both use it.
pub(crate) fn accepted_answer(f: &Finding) -> Option<&FindingAnswer> {
    f.answer
        .as_ref()
        .filter(|a| a.verdict == FindingAnswerVerdict::Accepted)
}

fn evidence_for(d: &Dimension, findings: &[Finding]) -> EvidenceInput {
    let named: Option<BTreeSet<&str>> = d
        .evidence_ids
        .as_ref()
        .map(|ids| ids.iter().map(String::as_str).collect());
    let mut cited: BTreeSet<u32> = BTreeSet::new();
    let mut answers: BTreeSet<&str> = BTreeSet::new();
    let (mut graph, mut estimates) = (0u32, 0u32);
    for f in findings {
        if f.dimension.as_deref() != Some(d.key.as_str()) {
            continue;
        }
        let accepted = accepted_answer(f);
        let included = match &named {
            None => true,
            Some(ids) => ids.contains(f.id.as_str()) || accepted.is_some(),
        };
        if !included {
            continue;
        }
        if let Some(a) = accepted {
            answers.insert(a.question_id.as_str());
        }
        match &f.grounding {
            Grounding::Cited { source_ids } => cited.extend(source_ids.iter().copied()),
            Grounding::Graph { .. } => graph += 1,
            Grounding::Estimate { .. } => estimates += 1,
        }
    }
    EvidenceInput {
        cited: cited
            .into_iter()
            .map(|id| CitedSource {
                id,
                tier: None,
                published_at: None,
            })
            .collect(),
        graph_findings: graph,
        estimates,
        accepted_answers: u32::try_from(answers.len()).unwrap_or(u32::MAX),
        graph_counts_as_cited: d.key == "founder",
    }
}

fn to_u32(n: usize) -> u32 {
    u32::try_from(n).unwrap_or(u32::MAX)
}

/// Full assessment of a report. Pure; the same report gives the same output.
pub fn assess(report: &Report) -> Result<Assessment, ModelError> {
    let model = model_of(report)?;
    let lens = report.scenario.funding;
    let gate = report.gate;
    let dims = &report.dimensions;

    let points: Vec<f64> = dims
        .iter()
        .map(|d| {
            if model == 2 {
                model::weight_points(lens, &d.key)
            } else {
                d.weight
            }
        })
        .collect();
    let total_points: f64 = points.iter().sum();

    let evidence: Vec<EvidenceInput> = dims
        .iter()
        .map(|d| evidence_for(d, &report.findings))
        .collect();
    let levels: Vec<ConfidenceLevel> = evidence
        .iter()
        .map(|e| confidence::level(&CONFIDENCE_RULES, e))
        .collect();

    let dimensions: Vec<DimensionAssessment> = dims
        .iter()
        .enumerate()
        .map(|(i, d)| {
            let assessed = is_assessed(d);
            DimensionAssessment {
                key: d.key.clone(),
                assessed,
                score: d.score,
                band: assessed.then(|| band(d.score)),
                weight_points: points[i],
                weight_share: if total_points > 0.0 {
                    points[i] / total_points
                } else {
                    0.0
                },
                core: model == 2 && model::is_core(lens, &d.key),
                confidence: levels[i],
                evidence: evidence[i].counts(),
                next_level: confidence::next_level(&CONFIDENCE_RULES, &evidence[i]),
            }
        })
        .collect();

    let assessed_idx: Vec<usize> = (0..dims.len()).filter(|i| is_assessed(&dims[*i])).collect();
    let weighted: Vec<(f64, ConfidenceLevel)> = assessed_idx
        .iter()
        .map(|i| (points[*i], levels[*i]))
        .collect();
    let overall_conf = confidence::overall_level(&weighted);

    let mut out = Assessment {
        model,
        lens,
        gate,
        overall: 0.0,
        verdict: Verdict::Incomplete,
        confidence: overall_conf,
        assessed: to_u32(assessed_idx.len()),
        total: to_u32(dims.len()),
        dimensions,
        dealbreakers: Vec::new(),
        reasons: Vec::new(),
        missing_evidence: Vec::new(),
    };

    if model == 1 {
        let s = summarize(dims, gate);
        out.overall = s.overall;
        out.verdict = s.verdict;
        return Ok(out);
    }

    let den: f64 = assessed_idx.iter().map(|i| points[*i]).sum();
    out.overall = if den > 0.0 {
        assessed_idx
            .iter()
            .map(|i| dims[*i].score * points[*i])
            .sum::<f64>()
            / den
    } else {
        0.0
    };
    decide(&mut out, report, &levels);
    Ok(out)
}

fn reason(code: ReasonCode, dimension: Option<&str>) -> Reason {
    Reason {
        code,
        dimension: dimension.map(str::to_string),
    }
}

/// Model 2 verdict decision table, first matching row wins.
fn decide(out: &mut Assessment, report: &Report, levels: &[ConfidenceLevel]) {
    let lens = out.lens;
    let dims = &report.dimensions;
    let (overall, gate) = (out.overall, out.gate);

    // Row 1.
    if out.total == 0 || (out.assessed as usize) < min_assessed(out.total as usize) {
        out.verdict = Verdict::Incomplete;
        out.reasons.push(reason(ReasonCode::Incomplete, None));
        return;
    }

    // Core dimension state; a core key absent from the report counts as unassessed.
    let core_state = |key: &str| {
        dims.iter()
            .position(|d| d.key == key)
            .filter(|i| is_assessed(&dims[*i]))
    };

    // Row 2.
    for (i, d) in dims.iter().enumerate() {
        if is_assessed(d)
            && model::is_core(lens, &d.key)
            && d.score <= DEALBREAKER_MAX_SCORE + TOLERANCE
            && levels[i] >= DEALBREAKER_MIN_CONFIDENCE
        {
            out.dealbreakers.push(Dealbreaker {
                dimension: d.key.clone(),
                score: d.score,
                confidence: levels[i],
            });
        }
    }
    if !out.dealbreakers.is_empty() {
        out.verdict = Verdict::NoGo;
        out.reasons = out
            .dealbreakers
            .iter()
            .map(|b| reason(ReasonCode::Dealbreaker, Some(&b.dimension)))
            .collect();
        return;
    }

    // Core dimensions that are assessed with low confidence, in lens order.
    let mut core_unassessed: Vec<&str> = Vec::new();
    let mut core_unconfirmed: Vec<usize> = Vec::new();
    for key in model::core_dimensions(lens) {
        match core_state(key) {
            None => core_unassessed.push(key),
            Some(i) if levels[i] == ConfidenceLevel::Low => core_unconfirmed.push(i),
            Some(_) => {}
        }
    }
    let unconfirmed_low: Vec<usize> = core_unconfirmed
        .iter()
        .copied()
        .filter(|i| dims[*i].score <= DEALBREAKER_MAX_SCORE + TOLERANCE)
        .collect();

    // Low-confidence assessed dimensions: unconfirmed low scores first, then
    // by points descending, then canonical order (stable on report order).
    let missing = || {
        let mut idx: Vec<usize> = (0..dims.len())
            .filter(|i| is_assessed(&dims[*i]) && levels[*i] == ConfidenceLevel::Low)
            .collect();
        idx.sort_by(|a, b| {
            let (ua, ub) = (unconfirmed_low.contains(a), unconfirmed_low.contains(b));
            ub.cmp(&ua)
                .then(
                    out.dimensions[*b]
                        .weight_points
                        .total_cmp(&out.dimensions[*a].weight_points),
                )
                .then(
                    model::canonical_index(&dims[*a].key)
                        .cmp(&model::canonical_index(&dims[*b].key)),
                )
        });
        idx.into_iter()
            .map(|i| dims[i].key.clone())
            .collect::<Vec<_>>()
    };

    // Row 3.
    if out.confidence == ConfidenceLevel::Low {
        out.verdict = Verdict::NeedsEvidence;
        out.reasons.push(reason(ReasonCode::LowConfidence, None));
        out.reasons.extend(
            unconfirmed_low
                .iter()
                .map(|i| reason(ReasonCode::UnconfirmedLowScore, Some(&dims[*i].key))),
        );
        out.missing_evidence = missing();
        return;
    }

    // Row 4.
    if overall < gate - NO_GO_MARGIN - TOLERANCE {
        out.verdict = Verdict::NoGo;
        out.reasons.push(reason(ReasonCode::BelowNoGoFloor, None));
        return;
    }

    // Row 5.
    let below_gate = overall < gate - TOLERANCE;
    if !below_gate && core_unassessed.is_empty() && core_unconfirmed.is_empty() {
        out.verdict = Verdict::Go;
        return;
    }

    // Row 6.
    out.verdict = Verdict::Conditional;
    if below_gate {
        out.reasons.push(reason(ReasonCode::BelowGate, None));
    }
    out.reasons.extend(
        core_unassessed
            .iter()
            .map(|k| reason(ReasonCode::CoreUnassessed, Some(k))),
    );
    for i in &core_unconfirmed {
        let code = if unconfirmed_low.contains(i) {
            ReasonCode::UnconfirmedLowScore
        } else {
            ReasonCode::CoreLowConfidence
        };
        out.reasons.push(reason(code, Some(&dims[*i].key)));
    }
    if !core_unconfirmed.is_empty() {
        out.missing_evidence = missing();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn band_index_floors_and_clamps() {
        let cases = [
            (0.0, 1),
            (1.0, 1),
            (2.9, 1),
            (3.0, 2),
            (4.99, 2),
            (5.0, 3),
            (6.9, 3),
            (7.0, 4),
            (8.5, 4),
            (9.0, 5),
            (10.0, 5),
            (12.0, 5),
        ];
        for (score, want) in cases {
            assert_eq!(band(score), want, "{score}");
        }
    }

    #[test]
    fn model_is_two_only_when_stamped() {
        let mut r: Report = serde_json::from_value(serde_json::json!({
            "ideaId":"x","version":1,"scenario":{"market":"US","funding":"vc"},
            "thesis":"t","dimensions":[],"findings":[],"assumptions":[],"sources":[],
            "createdAt":"2026-01-01T00:00:00Z"}))
        .expect("report");
        assert_eq!(model_of(&r), Ok(1));
        r.scoring_model = Some(2);
        assert_eq!(model_of(&r), Ok(2));
        for n in [0, 1, 3] {
            r.scoring_model = Some(n);
            assert_eq!(model_of(&r), Err(ModelError(n)));
            assert_eq!(assess(&r).unwrap_err().code(), "invalid");
        }
    }
}
