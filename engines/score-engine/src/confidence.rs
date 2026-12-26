//! Per-dimension and overall confidence from the evidence behind a score.
//!
//! Pure rule functions over [`EvidenceInput`]; `assess.rs` builds the input
//! from the report. Estimates never raise a level.

use std::collections::BTreeSet;

use contracts_types::{ConfidenceLevel, EvidenceCounts, EvidenceDelta, NextLevel, NextLevelTarget};

use crate::model::{level_points, ConfidenceRules, CONF_HIGH_FROM, CONF_LOW_BELOW, TOLERANCE};

/// One distinct cited source. `tier` and `published_at` are reserved for the
/// work package that grades sources; the current rules ignore them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CitedSource {
    pub id: u32,
    pub tier: Option<String>,
    pub published_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct EvidenceInput {
    /// Distinct cited sources (callers deduplicate by id; [`EvidenceInput::counts`] does too).
    pub cited: Vec<CitedSource>,
    pub graph_findings: u32,
    pub estimates: u32,
    pub accepted_answers: u32,
    /// True only for the `founder` dimension: graph findings count as cited sources.
    pub graph_counts_as_cited: bool,
}

impl EvidenceInput {
    fn distinct_sources(&self) -> u32 {
        let ids: BTreeSet<u32> = self.cited.iter().map(|c| c.id).collect();
        u32::try_from(ids.len()).unwrap_or(u32::MAX)
    }

    pub fn counts(&self) -> EvidenceCounts {
        EvidenceCounts {
            cited_sources: self.distinct_sources(),
            graph_findings: self.graph_findings,
            estimates: self.estimates,
            accepted_answers: self.accepted_answers,
        }
    }

    /// `s` of the ADR: cited sources, plus graph findings for the founder.
    fn effective_sources(&self) -> u32 {
        let s = self.distinct_sources();
        if self.graph_counts_as_cited {
            s.saturating_add(self.graph_findings)
        } else {
            s
        }
    }
}

pub fn level(rules: &ConfidenceRules, e: &EvidenceInput) -> ConfidenceLevel {
    let s = e.effective_sources();
    let a = e.accepted_answers;
    if s >= rules.high_sources || (s >= rules.high_sources_with_answer && a >= 1) {
        ConfidenceLevel::High
    } else if s >= 1
        || a >= 1
        || (!e.graph_counts_as_cited && e.graph_findings >= rules.medium_graph_findings)
    {
        ConfidenceLevel::Medium
    } else {
        ConfidenceLevel::Low
    }
}

fn delta(cited: u32, graph: u32, answers: u32) -> EvidenceDelta {
    EvidenceDelta {
        cited_sources: (cited > 0).then_some(cited),
        graph_findings: (graph > 0).then_some(graph),
        accepted_answers: (answers > 0).then_some(answers),
    }
}

fn triple(d: &EvidenceDelta) -> (u32, u32, u32) {
    (
        d.cited_sources.unwrap_or(0),
        d.graph_findings.unwrap_or(0),
        d.accepted_answers.unwrap_or(0),
    )
}

/// Drop duplicates and alternatives that need at least as much of everything as another one.
fn drop_dominated(alts: Vec<EvidenceDelta>) -> Vec<EvidenceDelta> {
    let keep = |i: usize| {
        let (a, b, c) = triple(&alts[i]);
        !alts.iter().enumerate().any(|(j, o)| {
            let (x, y, z) = triple(o);
            let dominates = x <= a && y <= b && z <= c;
            // A strictly smaller alternative wins; of two equal ones the first stays.
            dominates && ((x, y, z) != (a, b, c) || j < i)
        })
    };
    let kept: Vec<usize> = (0..alts.len()).filter(|i| keep(*i)).collect();
    alts.iter()
        .enumerate()
        .filter(|(i, _)| kept.contains(i))
        .map(|(_, d)| *d)
        .collect()
}

/// Alternatives that each reach the next level alone; `None` at `high`.
pub fn next_level(rules: &ConfidenceRules, e: &EvidenceInput) -> Option<NextLevel> {
    let s = e.effective_sources();
    let a = e.accepted_answers;
    let g = e.graph_findings;
    match level(rules, e) {
        ConfidenceLevel::High => None,
        ConfidenceLevel::Medium => Some(NextLevel {
            level: NextLevelTarget::High,
            alternatives: drop_dominated(vec![
                delta(rules.high_sources.saturating_sub(s), 0, 0),
                delta(
                    rules.high_sources_with_answer.saturating_sub(s),
                    0,
                    1u32.saturating_sub(a),
                ),
            ]),
        }),
        ConfidenceLevel::Low => {
            let graph = if e.graph_counts_as_cited {
                1
            } else {
                rules.medium_graph_findings.saturating_sub(g).max(1)
            };
            Some(NextLevel {
                level: NextLevelTarget::Medium,
                alternatives: drop_dominated(vec![
                    delta(1, 0, 0),
                    delta(0, 0, 1),
                    delta(0, graph, 0),
                ]),
            })
        }
    }
}

/// Weighted mean of level points over `(points, level)` pairs of assessed
/// dimensions; no weight at all is `low`.
pub fn overall_level(items: &[(f64, ConfidenceLevel)]) -> ConfidenceLevel {
    let den: f64 = items.iter().map(|(p, _)| *p).sum();
    if den <= 0.0 {
        return ConfidenceLevel::Low;
    }
    let m = items.iter().map(|(p, l)| p * level_points(*l)).sum::<f64>() / den;
    if m < CONF_LOW_BELOW - TOLERANCE {
        ConfidenceLevel::Low
    } else if m >= CONF_HIGH_FROM - TOLERANCE {
        ConfidenceLevel::High
    } else {
        ConfidenceLevel::Medium
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::CONFIDENCE_RULES as R;

    fn src(ids: &[u32]) -> Vec<CitedSource> {
        ids.iter()
            .map(|id| CitedSource {
                id: *id,
                tier: None,
                published_at: None,
            })
            .collect()
    }

    fn ev(ids: &[u32], graph: u32, est: u32, ans: u32, founder: bool) -> EvidenceInput {
        EvidenceInput {
            cited: src(ids),
            graph_findings: graph,
            estimates: est,
            accepted_answers: ans,
            graph_counts_as_cited: founder,
        }
    }

    fn lv(e: &EvidenceInput) -> ConfidenceLevel {
        level(&R, e)
    }

    #[test]
    fn rule_table() {
        use ConfidenceLevel::*;
        assert_eq!(lv(&ev(&[1, 2, 3], 0, 0, 0, false)), High);
        assert_eq!(lv(&ev(&[1, 1, 1], 0, 0, 0, false)), Medium, "one source");
        assert_eq!(lv(&ev(&[1, 2], 0, 0, 0, false)), Medium);
        assert_eq!(lv(&ev(&[1, 2], 0, 0, 1, false)), High);
        assert_eq!(lv(&ev(&[], 0, 0, 1, false)), Medium);
        assert_eq!(lv(&ev(&[], 0, 0, 0, false)), Low, "partial counts nothing");
        assert_eq!(lv(&ev(&[], 2, 0, 0, false)), Medium);
        assert_eq!(lv(&ev(&[], 1, 0, 0, false)), Low);
        assert_eq!(lv(&ev(&[], 1, 0, 0, true)), Medium);
        assert_eq!(lv(&ev(&[], 3, 0, 0, true)), High);
        assert_eq!(lv(&ev(&[], 0, 9, 0, false)), Low);
        assert_eq!(lv(&ev(&[], 0, 9, 0, true)), Low);
        assert_eq!(lv(&ev(&[1], 2, 0, 1, true)), High);
    }

    #[test]
    fn counts_deduplicate_sources() {
        let e = ev(&[4, 4, 5], 2, 1, 3, false);
        assert_eq!(
            e.counts(),
            EvidenceCounts {
                cited_sources: 2,
                graph_findings: 2,
                estimates: 1,
                accepted_answers: 3
            }
        );
    }

    fn alts(e: &EvidenceInput) -> (NextLevelTarget, Vec<(u32, u32, u32)>) {
        let n = next_level(&R, e).expect("below high");
        (n.level, n.alternatives.iter().map(triple).collect())
    }

    #[test]
    fn next_level_alternatives() {
        use NextLevelTarget::*;
        assert_eq!(
            alts(&ev(&[], 0, 0, 0, false)),
            (Medium, vec![(1, 0, 0), (0, 0, 1), (0, 2, 0)])
        );
        assert_eq!(
            alts(&ev(&[], 1, 0, 0, false)),
            (Medium, vec![(1, 0, 0), (0, 0, 1), (0, 1, 0)])
        );
        assert_eq!(
            alts(&ev(&[], 0, 0, 0, true)),
            (Medium, vec![(1, 0, 0), (0, 0, 1), (0, 1, 0)])
        );
        assert_eq!(
            alts(&ev(&[1], 0, 0, 0, false)),
            (High, vec![(2, 0, 0), (1, 0, 1)])
        );
        assert_eq!(
            alts(&ev(&[1, 2], 0, 0, 0, false)),
            (High, vec![(1, 0, 0), (0, 0, 1)])
        );
        // One accepted answer and no source: two more sources dominate three.
        assert_eq!(alts(&ev(&[], 0, 0, 1, false)), (High, vec![(2, 0, 0)]));
        assert!(next_level(&R, &ev(&[1, 2, 3], 0, 0, 0, false)).is_none());
        assert!(next_level(&R, &ev(&[1, 2], 0, 0, 1, false)).is_none());
    }

    #[test]
    fn every_alternative_reaches_the_target_level() {
        for sources in 0..4u32 {
            for graph in 0..4u32 {
                for ans in 0..3u32 {
                    for founder in [false, true] {
                        let ids: Vec<u32> = (1..=sources).collect();
                        let e = ev(&ids, graph, 0, ans, founder);
                        let Some(n) = next_level(&R, &e) else {
                            continue;
                        };
                        let want = match n.level {
                            NextLevelTarget::Medium => ConfidenceLevel::Medium,
                            NextLevelTarget::High => ConfidenceLevel::High,
                        };
                        for d in &n.alternatives {
                            let (c, g, a) = triple(d);
                            let top = (1..=sources + c).collect::<Vec<u32>>();
                            let after = ev(&top, graph + g, 0, ans + a, founder);
                            assert!(lv(&after) >= want, "{e:?} + {d:?}");
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn level_is_monotonic_in_evidence() {
        for sources in 0..5u32 {
            for graph in 0..4u32 {
                for ans in 0..3u32 {
                    for founder in [false, true] {
                        let ids: Vec<u32> = (1..=sources).collect();
                        let base = lv(&ev(&ids, graph, 0, ans, founder));
                        let more = (1..=sources + 1).collect::<Vec<u32>>();
                        assert!(lv(&ev(&more, graph, 0, ans, founder)) >= base);
                        assert!(lv(&ev(&ids, graph + 1, 0, ans, founder)) >= base);
                        assert!(lv(&ev(&ids, graph, 0, ans + 1, founder)) >= base);
                        assert_eq!(lv(&ev(&ids, graph, 7, ans, founder)), base);
                    }
                }
            }
        }
    }

    #[test]
    fn overall_level_boundaries() {
        use ConfidenceLevel::*;
        assert_eq!(overall_level(&[]), Low);
        assert_eq!(overall_level(&[(0.0, High)]), Low);
        // m = 0.6 exactly: medium; 0.5999: low.
        assert_eq!(overall_level(&[(6.0, Medium), (4.0, Low)]), Medium);
        assert_eq!(overall_level(&[(5999.0, Medium), (4001.0, Low)]), Low);
        // m = 1.4 exactly: high; 1.3999: medium.
        assert_eq!(overall_level(&[(7.0, High), (3.0, Low)]), High);
        assert_eq!(overall_level(&[(6999.0, High), (3001.0, Low)]), Medium);
        assert_eq!(overall_level(&[(1.0, High), (1.0, Medium)]), High);
    }
}
