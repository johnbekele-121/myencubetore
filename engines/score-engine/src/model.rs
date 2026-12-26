//! Constants and tables of scoring model 2 (ADR-0002, "Engine design").
//!
//! Everything a calibration run may want to change lives here or in
//! [`ConfidenceRules`]; nothing else in the crate hard-codes a threshold.

use contracts_types::{ConfidenceLevel, Lens};

/// How far below the gate the overall may fall before the verdict is `no-go`.
/// Equals the legacy `CONDITIONAL_FLOOR` (5.5) at the default gate of 6.5.
pub const NO_GO_MARGIN: f64 = 1.0;
/// A core dimension scoring at or below this (inclusive) is a dealbreaker.
pub const DEALBREAKER_MAX_SCORE: f64 = 3.0;
/// A dealbreaker needs at least this confidence on its dimension.
pub const DEALBREAKER_MIN_CONFIDENCE: ConfidenceLevel = ConfidenceLevel::Medium;
/// Overall confidence points (low 0, medium 1, high 2), weighted mean below this is `low`.
pub const CONF_LOW_BELOW: f64 = 0.6;
/// Weighted mean at or above this is `high`.
pub const CONF_HIGH_FROM: f64 = 1.4;
/// Tolerance for every floating-point comparison against a threshold.
pub const TOLERANCE: f64 = 1e-9;

/// Thresholds of the per-dimension confidence rule, in one place so a later
/// work package changes numbers (or adds tier and date terms) here only.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ConfidenceRules {
    /// Distinct cited sources that alone give `high`.
    pub high_sources: u32,
    /// Distinct cited sources that give `high` together with one accepted answer.
    pub high_sources_with_answer: u32,
    /// Graph findings that give `medium` (not for the founder dimension).
    pub medium_graph_findings: u32,
}

pub const CONFIDENCE_RULES: ConfidenceRules = ConfidenceRules {
    high_sources: 3,
    high_sources_with_answer: 2,
    medium_graph_findings: 2,
};

/// Canonical dimension order; also the tie-break for `missingEvidence`.
pub const DIMENSION_ORDER: [&str; 9] = [
    "market",
    "problem",
    "customer",
    "competition",
    "regulatory",
    "feasibility",
    "gtm",
    "economics",
    "founder",
];

/// Points for a dimension key outside the table.
pub const UNKNOWN_DIMENSION_POINTS: f64 = 1.0;

/// Relative points per lens: `[bootstrapped, angel, vc, grant]`, in
/// [`DIMENSION_ORDER`]. Angel is the mean of bootstrapped and vc.
const WEIGHTS: [(&str, [f64; 4]); 9] = [
    ("market", [1.0, 2.0, 3.0, 1.0]),
    ("problem", [3.0, 3.0, 3.0, 3.0]),
    ("customer", [3.0, 3.0, 3.0, 2.0]),
    ("competition", [1.0, 2.0, 3.0, 1.0]),
    ("regulatory", [1.0, 1.0, 1.0, 2.0]),
    ("feasibility", [2.0, 1.5, 1.0, 3.0]),
    ("gtm", [2.0, 2.0, 2.0, 1.0]),
    ("economics", [3.0, 2.5, 2.0, 1.0]),
    ("founder", [2.0, 2.0, 2.0, 2.0]),
];

fn lens_column(lens: Lens) -> usize {
    match lens {
        Lens::Bootstrapped => 0,
        Lens::Angel => 1,
        Lens::Vc => 2,
        Lens::Grant => 3,
    }
}

/// Relative weight of `key` under `lens`; unknown keys get one point.
pub fn weight_points(lens: Lens, key: &str) -> f64 {
    WEIGHTS
        .iter()
        .find(|(k, _)| *k == key)
        .map_or(UNKNOWN_DIMENSION_POINTS, |(_, w)| w[lens_column(lens)])
}

/// Core dimensions of a lens: all must be assessed and confident for `go`.
pub fn core_dimensions(lens: Lens) -> &'static [&'static str] {
    match lens {
        Lens::Angel | Lens::Grant => &["problem", "customer", "regulatory"],
        Lens::Bootstrapped => &["problem", "customer", "regulatory", "economics"],
        Lens::Vc => &["problem", "customer", "regulatory", "market"],
    }
}

pub fn is_core(lens: Lens, key: &str) -> bool {
    core_dimensions(lens).contains(&key)
}

/// Position of `key` in [`DIMENSION_ORDER`]; unknown keys sort after all known.
pub fn canonical_index(key: &str) -> usize {
    DIMENSION_ORDER
        .iter()
        .position(|k| *k == key)
        .unwrap_or(DIMENSION_ORDER.len())
}

/// Confidence points of a level for the weighted overall mean.
pub fn level_points(level: ConfidenceLevel) -> f64 {
    match level {
        ConfidenceLevel::Low => 0.0,
        ConfidenceLevel::Medium => 1.0,
        ConfidenceLevel::High => 2.0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LENSES: [Lens; 4] = [Lens::Bootstrapped, Lens::Angel, Lens::Vc, Lens::Grant];

    fn sum(lens: Lens) -> f64 {
        DIMENSION_ORDER.iter().map(|k| weight_points(lens, k)).sum()
    }

    #[test]
    fn constants_have_the_adr_values() {
        assert_eq!(NO_GO_MARGIN, 1.0);
        assert_eq!(DEALBREAKER_MAX_SCORE, 3.0);
        assert_eq!(DEALBREAKER_MIN_CONFIDENCE, ConfidenceLevel::Medium);
        assert_eq!((CONF_LOW_BELOW, CONF_HIGH_FROM), (0.6, 1.4));
        assert_eq!(
            CONFIDENCE_RULES,
            ConfidenceRules {
                high_sources: 3,
                high_sources_with_answer: 2,
                medium_graph_findings: 2
            }
        );
    }

    #[test]
    fn rows_sum_to_18_19_20_16() {
        assert_eq!(sum(Lens::Bootstrapped), 18.0);
        assert_eq!(sum(Lens::Angel), 19.0);
        assert_eq!(sum(Lens::Vc), 20.0);
        assert_eq!(sum(Lens::Grant), 16.0);
    }

    #[test]
    fn angel_is_the_mean_of_bootstrapped_and_vc() {
        for k in DIMENSION_ORDER {
            let mean = (weight_points(Lens::Bootstrapped, k) + weight_points(Lens::Vc, k)) / 2.0;
            assert_eq!(weight_points(Lens::Angel, k), mean, "{k}");
        }
    }

    #[test]
    fn table_keys_follow_canonical_order_and_points_fit_the_weight_range() {
        for (i, (k, w)) in WEIGHTS.iter().enumerate() {
            assert_eq!(*k, DIMENSION_ORDER[i]);
            assert!(w.iter().all(|p| (0.0..=3.0).contains(p)));
        }
    }

    #[test]
    fn spot_values_and_unknown_key() {
        assert_eq!(weight_points(Lens::Vc, "market"), 3.0);
        assert_eq!(weight_points(Lens::Grant, "feasibility"), 3.0);
        assert_eq!(weight_points(Lens::Angel, "economics"), 2.5);
        assert_eq!(weight_points(Lens::Vc, "mystery"), 1.0);
    }

    #[test]
    fn core_sets_by_lens() {
        assert_eq!(core_dimensions(Lens::Angel), core_dimensions(Lens::Grant));
        assert_eq!(
            core_dimensions(Lens::Bootstrapped),
            ["problem", "customer", "regulatory", "economics"]
        );
        assert_eq!(
            core_dimensions(Lens::Vc),
            ["problem", "customer", "regulatory", "market"]
        );
        for l in LENSES {
            assert!(is_core(l, "problem") && !is_core(l, "gtm"));
        }
    }

    #[test]
    fn canonical_order_and_level_points() {
        assert_eq!(canonical_index("market"), 0);
        assert_eq!(canonical_index("founder"), 8);
        assert_eq!(canonical_index("zzz"), 9);
        assert_eq!(level_points(ConfidenceLevel::Low), 0.0);
        assert_eq!(level_points(ConfidenceLevel::Medium), 1.0);
        assert_eq!(level_points(ConfidenceLevel::High), 2.0);
    }
}
