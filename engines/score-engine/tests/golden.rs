//! Golden cases A to L of ADR-0002 (numbers computed by hand there).

use contracts_types::{
    Assessment, ConfidenceLevel, Lens, Op, ReasonCode, Report, ReportPatch, Verdict,
};
use score_engine::model::{weight_points, DIMENSION_ORDER};
use score_engine::{apply_patch, apply_patch_full};

fn assess(r: &Report) -> Assessment {
    score_engine::assess(r).expect("supported scoring model")
}
use serde_json::{json, Value};

const OWNERS: [&str; 9] = [
    "market",
    "customer",
    "customer",
    "intel",
    "compliance",
    "tech",
    "bizdev",
    "cfo",
    "founder",
];

#[derive(Clone, Copy)]
enum Ev {
    /// Three distinct cited sources.
    H,
    /// One cited source.
    M,
    /// Estimates only.
    L,
    /// Two graph findings (founder: medium).
    F2,
}

fn findings_for(key: &str, ev: Ev) -> Vec<Value> {
    let cited = |n: u32| {
        json!({"id": format!("f-{key}-{n}"), "persona": "intel", "text": "t", "dimension": key,
               "grounding": {"kind": "cited", "sourceIds": [n]}})
    };
    match ev {
        Ev::H => (1..=3).map(cited).collect(),
        Ev::M => vec![cited(1)],
        Ev::L => vec![json!({"id": format!("f-{key}-e"), "persona": "intel", "text": "t",
                    "dimension": key, "grounding": {"kind": "estimate", "method": "guess"}})],
        Ev::F2 => (1..=2)
            .map(|n| {
                json!({"id": format!("f-{key}-g{n}"), "persona": "founder", "text": "t",
                       "dimension": key, "grounding": {"kind": "graph", "nodeIds": [format!("n{n}")]}})
            })
            .collect(),
    }
}

/// Scores and evidence in `DIMENSION_ORDER`; `None` score = unassessed.
fn report(funding: &str, scores: [Option<f64>; 9], ev: [Ev; 9]) -> Report {
    let dims: Vec<Value> = DIMENSION_ORDER
        .iter()
        .enumerate()
        .map(|(i, k)| {
            json!({"key": k, "label": k, "weight": 1.0, "score": scores[i].unwrap_or(0.0),
                   "owner": OWNERS[i], "assessed": scores[i].is_some()})
        })
        .collect();
    let findings: Vec<Value> = DIMENSION_ORDER
        .iter()
        .enumerate()
        .flat_map(|(i, k)| findings_for(k, ev[i]))
        .collect();
    let sources: Vec<Value> = (1..=3)
        .map(|n| {
            json!({"id": n, "title": "s", "publisher": "p", "kind": "docs", "url": "https://x.dev"})
        })
        .collect();
    serde_json::from_value(json!({
        "ideaId": "golden", "version": 1, "scoringModel": 2,
        "scenario": {"market": "US", "funding": funding},
        "thesis": "A thesis that is long enough.", "dimensions": dims, "findings": findings,
        "assumptions": [], "sources": sources, "gate": 6.5, "createdAt": "2026-12-26T00:00:00Z"
    }))
    .expect("golden report")
}

fn all(s: [f64; 9]) -> [Option<f64>; 9] {
    s.map(Some)
}

fn close(a: f64, b: f64) {
    assert!((a - b).abs() < 1e-4, "{a} vs {b}");
}

fn codes(a: &Assessment) -> Vec<(ReasonCode, Option<&str>)> {
    a.reasons
        .iter()
        .map(|r| (r.code, r.dimension.as_deref()))
        .collect()
}

#[test]
fn a_strong_idea_is_go() {
    use Ev::*;
    let r = report(
        "bootstrapped",
        all([7.0, 9.0, 8.0, 6.0, 7.0, 8.0, 7.0, 8.0, 7.0]),
        [H, H, H, M, M, H, M, H, F2],
    );
    let a = assess(&r);
    close(a.overall, 139.0 / 18.0);
    close(a.overall, 7.7222);
    assert_eq!(a.confidence, ConfidenceLevel::High);
    assert_eq!(a.verdict, Verdict::Go);
    assert!(a.dealbreakers.is_empty() && a.reasons.is_empty() && a.missing_evidence.is_empty());
    assert_eq!(
        (a.model, a.lens, a.assessed, a.total),
        (2, Lens::Bootstrapped, 9, 9)
    );
    let founder = &a.dimensions[8];
    assert_eq!(founder.confidence, ConfidenceLevel::Medium);
    assert_eq!(founder.evidence.graph_findings, 2);
    let share: f64 = a.dimensions.iter().map(|d| d.weight_share).sum();
    close(share, 1.0);
    assert_eq!(a.dimensions[1].band, Some(5));
    assert!(a.dimensions[1].core && !a.dimensions[0].core);
}

#[test]
fn b_weak_idea_is_no_go_below_the_floor() {
    use Ev::M;
    let r = report(
        "bootstrapped",
        all([4.0, 4.0, 4.0, 3.0, 5.0, 6.0, 4.0, 4.0, 5.0]),
        [M; 9],
    );
    let a = assess(&r);
    close(a.overall, 78.0 / 18.0);
    assert_eq!(a.confidence, ConfidenceLevel::Medium);
    assert_eq!(a.verdict, Verdict::NoGo);
    assert!(a.dealbreakers.is_empty());
    assert_eq!(codes(&a), vec![(ReasonCode::BelowNoGoFloor, None)]);
}

#[test]
fn c_well_evidenced_weak_idea_has_a_dealbreaker() {
    use Ev::H;
    let r = report(
        "bootstrapped",
        all([8.0, 9.0, 3.0, 8.0, 8.0, 9.0, 8.0, 9.0, 8.0]),
        [H; 9],
    );
    let a = assess(&r);
    close(a.overall, 137.0 / 18.0);
    assert!(a.overall > 6.5);
    assert_eq!(a.confidence, ConfidenceLevel::High);
    assert_eq!(a.verdict, Verdict::NoGo);
    assert_eq!(a.dealbreakers.len(), 1);
    let d = &a.dealbreakers[0];
    assert_eq!(
        (d.dimension.as_str(), d.score, d.confidence),
        ("customer", 3.0, ConfidenceLevel::High)
    );
    assert_eq!(codes(&a), vec![(ReasonCode::Dealbreaker, Some("customer"))]);
}

#[test]
fn d_promising_thin_evidence_needs_evidence() {
    use Ev::{L, M};
    let r = report(
        "vc",
        all([8.0, 8.0, 7.0, 7.0, 7.0, 7.0, 7.0, 7.0, 7.0]),
        [L, M, L, L, L, L, L, L, L],
    );
    let a = assess(&r);
    close(a.overall, 7.3);
    assert_eq!(a.confidence, ConfidenceLevel::Low);
    assert_eq!(a.verdict, Verdict::NeedsEvidence);
    assert_eq!(
        a.missing_evidence,
        [
            "market",
            "customer",
            "competition",
            "gtm",
            "economics",
            "founder",
            "regulatory",
            "feasibility"
        ]
    );
    assert_eq!(a.reasons[0].code, ReasonCode::LowConfidence);
    assert_eq!(a.reasons.len(), 1);
    // Each low dimension says what would lift it.
    let n = a.dimensions[0]
        .next_level
        .as_ref()
        .expect("low has a next level");
    assert_eq!(n.alternatives.len(), 3);
    assert!(a.dimensions[1].next_level.is_some(), "medium has high next");
}

#[test]
fn e_incomplete() {
    use Ev::M;
    let s = [
        None,
        Some(8.0),
        Some(8.0),
        None,
        None,
        Some(7.0),
        Some(7.0),
        Some(7.0),
        Some(7.0),
    ];
    let a = assess(&report("bootstrapped", s, [M; 9]));
    close(a.overall, 111.0 / 15.0);
    close(a.overall, 7.4);
    assert_eq!(a.confidence, ConfidenceLevel::Medium);
    assert_eq!((a.assessed, a.total), (6, 9));
    assert_eq!(a.verdict, Verdict::Incomplete);
    assert_eq!(codes(&a), vec![(ReasonCode::Incomplete, None)]);
    assert!(a.dimensions[0].band.is_none());
}

/// ShiftPlate fixture of `score-engine/src/lib.rs`, without `scoringModel`.
fn shiftplate() -> Report {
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
        "sources": [], "createdAt": "2026-12-22T10:00:00Z"
    }))
    .expect("shiftplate")
}

#[test]
fn f_old_report_scores_as_before() {
    let r = shiftplate();
    let a = assess(&r);
    close(a.overall, 61.4 / 9.75);
    close(a.overall, 6.2974);
    assert_eq!(a.model, 1);
    assert_eq!(a.verdict, Verdict::Conditional);
    assert_eq!(a.confidence, ConfidenceLevel::Low);
    assert!(a.dealbreakers.is_empty() && a.reasons.is_empty() && a.missing_evidence.is_empty());
    close(a.dimensions[3].weight_share, 1.25 / 9.75);
    assert_eq!(a.dimensions[3].weight_points, 1.25);
    assert!(a.dimensions.iter().all(|d| !d.core));
    // Identical to the legacy summary.
    let s = score_engine::summarize(&r.dimensions, r.gate);
    assert_eq!((a.overall, a.verdict), (s.overall, s.verdict));
    // A dealbreaker-shaped score does not block a legacy report.
    let mut low = shiftplate();
    low.dimensions[2].score = 2.0;
    let a = assess(&low);
    assert!(a.dealbreakers.is_empty());
    assert_ne!(a.verdict, Verdict::NeedsEvidence);
}

#[test]
fn g_core_low_confidence_blocks_go() {
    use Ev::{H, L};
    let r = report("bootstrapped", all([8.0; 9]), [H, H, H, H, L, H, H, H, H]);
    let a = assess(&r);
    close(a.overall, 8.0);
    assert_eq!(a.confidence, ConfidenceLevel::High);
    assert_eq!(a.verdict, Verdict::Conditional);
    assert_eq!(
        codes(&a),
        vec![(ReasonCode::CoreLowConfidence, Some("regulatory"))]
    );
    assert_eq!(a.missing_evidence, ["regulatory"]);
}

#[test]
fn h_low_score_unconfirmed_is_not_a_dealbreaker() {
    use Ev::{H, L};
    let mut s = [8.0; 9];
    s[2] = 2.0;
    let r = report("bootstrapped", all(s), [H, H, L, H, H, H, H, H, H]);
    let a = assess(&r);
    close(a.overall, 7.0);
    assert_eq!(a.confidence, ConfidenceLevel::High);
    assert_eq!(a.verdict, Verdict::Conditional);
    assert!(a.dealbreakers.is_empty());
    assert_eq!(
        codes(&a),
        vec![(ReasonCode::UnconfirmedLowScore, Some("customer"))]
    );
    assert_eq!(a.missing_evidence, ["customer"]);
}

fn uniform(score: f64, ev: Ev) -> Assessment {
    assess(&report("bootstrapped", all([score; 9]), [ev; 9]))
}

#[test]
fn i_boundaries() {
    use Ev::{H, M};
    // Gate and floor.
    let a = uniform(6.5, M);
    assert_eq!(a.overall, 6.5);
    assert_eq!(a.verdict, Verdict::Go);
    assert_eq!(uniform(6.49, M).verdict, Verdict::Conditional);
    assert_eq!(uniform(5.5, M).verdict, Verdict::Conditional);
    let a = uniform(5.49, M);
    assert_eq!(a.verdict, Verdict::NoGo);
    assert_eq!(codes(&a), vec![(ReasonCode::BelowNoGoFloor, None)]);
    // Dealbreaker line at medium confidence: 3.0 yes, 3.1 no.
    let with_customer = |score: f64, ev: Ev| {
        let mut s = [8.0; 9];
        s[2] = score;
        let mut e = [H; 9];
        e[2] = ev;
        assess(&report("bootstrapped", all(s), e))
    };
    assert_eq!(with_customer(3.0, M).dealbreakers.len(), 1);
    assert_eq!(with_customer(3.0, M).verdict, Verdict::NoGo);
    assert!(with_customer(3.1, M).dealbreakers.is_empty());
    // Non-core dimension at 2 with high confidence is no dealbreaker.
    let mut s = [8.0; 9];
    s[3] = 2.0;
    let a = assess(&report("bootstrapped", all(s), [H; 9]));
    assert!(a.dealbreakers.is_empty());
    assert_eq!(a.verdict, Verdict::Go);
    // A vc lens treats market as core, bootstrapped does not.
    let mut s = [8.0; 9];
    s[0] = 3.0;
    assert!(assess(&report("bootstrapped", all(s), [H; 9]))
        .dealbreakers
        .is_empty());
    assert_eq!(assess(&report("vc", all(s), [H; 9])).dealbreakers.len(), 1);
    // Confidence mean 0.6 is medium, 0.5999 is low (rule-level, see confidence tests).
}

#[test]
fn i_confidence_mean_boundaries_through_assess() {
    use Ev::{H, L, M};
    // bootstrapped points: market1 problem3 customer3 competition1 regulatory1
    // feasibility2 gtm2 economics3 founder2 = 18.
    // Medium on problem+customer+economics (9) => m = 9/18 = 0.5 => low.
    let ev = [L, M, M, L, L, L, L, M, L];
    assert_eq!(
        assess(&report("bootstrapped", all([7.0; 9]), ev)).confidence,
        ConfidenceLevel::Low
    );
    // Add medium on competition, regulatory (+2) and gtm (+2) => 13/18 = 0.72 => medium.
    let ev = [L, M, M, M, M, L, M, M, L];
    assert_eq!(
        assess(&report("bootstrapped", all([7.0; 9]), ev)).confidence,
        ConfidenceLevel::Medium
    );
    // High on six dimensions of weight 15, low elsewhere: m = 30/18 = 1.67 => high.
    let ev = [L, H, H, L, L, H, H, H, H];
    assert_eq!(
        assess(&report("bootstrapped", all([7.0; 9]), ev)).confidence,
        ConfidenceLevel::High
    );
}

fn one_dim_report(findings: Vec<Value>, evidence_ids: Option<Vec<&str>>) -> Report {
    let mut d = json!({"key":"market","label":"m","weight":1.0,"score":6.0,"owner":"market"});
    if let Some(ids) = evidence_ids {
        d["evidenceIds"] = json!(ids);
    }
    let sources: Vec<Value> = (1..=5)
        .map(|n| json!({"id": n, "title": "s", "publisher": "p", "kind": "docs", "url": "https://x.dev"}))
        .collect();
    serde_json::from_value(json!({
        "ideaId": "j", "version": 1, "scoringModel": 2,
        "scenario": {"market": "US", "funding": "vc"}, "thesis": "thesis thesis",
        "dimensions": [d], "findings": findings, "assumptions": [], "sources": sources,
        "createdAt": "2026-12-26T00:00:00Z"
    }))
    .expect("report")
}

fn cited(id: &str, src: &[u32], answer: Option<(&str, &str)>) -> Value {
    let mut f = json!({"id": id, "persona": "market", "text": "t", "dimension": "market",
                       "grounding": {"kind": "cited", "sourceIds": src}});
    if let Some((q, v)) = answer {
        f["answer"] = json!({"questionId": q, "verdict": v});
    }
    f
}

fn market_conf(r: &Report) -> ConfidenceLevel {
    assess(r).dimensions[0].confidence
}

#[test]
fn j_confidence_through_the_report() {
    use ConfidenceLevel::*;
    let three = vec![
        cited("a", &[1], None),
        cited("b", &[2], None),
        cited("c", &[3], None),
    ];
    assert_eq!(market_conf(&one_dim_report(three.clone(), None)), High);
    // Same source cited by three findings is one source.
    let same = vec![
        cited("a", &[1], None),
        cited("b", &[1], None),
        cited("c", &[1], None),
    ];
    let a = assess(&one_dim_report(same, None));
    assert_eq!(a.dimensions[0].evidence.cited_sources, 1);
    assert_eq!(a.dimensions[0].confidence, Medium);
    // Two cited, no answer: medium; with an accepted answer: high.
    let two = vec![cited("a", &[1], None), cited("b", &[2], None)];
    assert_eq!(market_conf(&one_dim_report(two.clone(), None)), Medium);
    let mut with_answer = two.clone();
    with_answer.push(cited("q", &[3], None));
    with_answer[2]["grounding"] = json!({"kind":"estimate","method":"founder says"});
    with_answer[2]["answer"] = json!({"questionId": "q1", "verdict": "accepted"});
    let a = assess(&one_dim_report(with_answer.clone(), None));
    assert_eq!(a.dimensions[0].confidence, High);
    assert_eq!(a.dimensions[0].evidence.accepted_answers, 1);
    // Accepted answer alone: medium. Partial alone: low.
    let mut only = vec![with_answer[2].clone()];
    assert_eq!(market_conf(&one_dim_report(only.clone(), None)), Medium);
    only[0]["answer"]["verdict"] = json!("partial");
    let a = assess(&one_dim_report(only, None));
    assert_eq!(a.dimensions[0].confidence, Low);
    assert_eq!(a.dimensions[0].evidence.accepted_answers, 0);
    // Graph findings: two are medium, one is low.
    let graph = |n: u32| {
        json!({"id": format!("g{n}"), "persona": "market", "text": "t",
        "dimension": "market", "grounding": {"kind": "graph", "nodeIds": [format!("n{n}")]}})
    };
    assert_eq!(
        market_conf(&one_dim_report(vec![graph(1), graph(2)], None)),
        Medium
    );
    assert_eq!(market_conf(&one_dim_report(vec![graph(1)], None)), Low);
    // Estimates never raise a level.
    let est = json!({"id": "e", "persona": "market", "text": "t", "dimension": "market",
        "grounding": {"kind": "estimate", "method": "guess"}});
    assert_eq!(
        market_conf(&one_dim_report(vec![est.clone(), est.clone()], None)),
        Low
    );
    // Named evidence ids restrict the set; accepted answers still count.
    let named = one_dim_report(three, Some(vec!["a"]));
    assert_eq!(market_conf(&named), Medium);
    let mut tail = vec![cited("a", &[1], None)];
    tail.push(with_answer[2].clone());
    assert_eq!(market_conf(&one_dim_report(tail, Some(vec!["a"]))), Medium);
    // Next-level alternatives for a medium dimension with two cited sources.
    let a = assess(&one_dim_report(two, None));
    let n = a.dimensions[0].next_level.as_ref().expect("next level");
    assert_eq!(n.alternatives.len(), 2);
    assert_eq!(n.alternatives[0].cited_sources, Some(1));
    assert_eq!(n.alternatives[1].accepted_answers, Some(1));
}

#[test]
fn j_founder_graph_findings_count_as_citations() {
    let f = |n: u32| {
        json!({"id": format!("g{n}"), "persona": "founder", "text": "t",
        "dimension": "founder", "grounding": {"kind": "graph", "nodeIds": [format!("n{n}")]}})
    };
    let mk = |count: u32| {
        let mut r = one_dim_report((1..=count).map(f).collect(), None);
        r.dimensions[0].key = "founder".into();
        r.dimensions[0].owner = contracts_types::PersonaId::Founder;
        r
    };
    assert_eq!(market_conf(&mk(1)), ConfidenceLevel::Medium);
    assert_eq!(market_conf(&mk(3)), ConfidenceLevel::High);
    assert_eq!(market_conf(&mk(0)), ConfidenceLevel::Low);
}

#[test]
fn k_lens_table() {
    for (lens, sum) in [
        (Lens::Bootstrapped, 18.0),
        (Lens::Angel, 19.0),
        (Lens::Vc, 20.0),
        (Lens::Grant, 16.0),
    ] {
        let total: f64 = DIMENSION_ORDER.iter().map(|k| weight_points(lens, k)).sum();
        assert_eq!(total, sum);
        let funding = serde_json::to_value(lens)
            .expect("lens")
            .as_str()
            .expect("str")
            .to_string();
        let a = assess(&report(&funding, all([6.0; 9]), [Ev::M; 9]));
        assert_eq!(a.lens, lens);
        let shares: f64 = a.dimensions.iter().map(|d| d.weight_share).sum();
        close(shares, 1.0);
        assert_eq!(a.dimensions[0].weight_points, weight_points(lens, "market"));
    }
    for k in DIMENSION_ORDER {
        let mean = (weight_points(Lens::Bootstrapped, k) + weight_points(Lens::Vc, k)) / 2.0;
        assert_eq!(weight_points(Lens::Angel, k), mean);
    }
}

#[test]
fn model_two_ignores_stored_weights() {
    let mut r = report("vc", all([7.0; 9]), [Ev::M; 9]);
    r.dimensions[0].weight = 0.0;
    let a = assess(&r);
    assert_eq!(a.dimensions[0].weight_points, 3.0);
}

// ---------- L: patch rules ----------

fn base() -> Report {
    use Ev::H;
    let mut r = report("bootstrapped", all([7.0; 9]), [H; 9]);
    for d in &mut r.dimensions {
        d.rationale = Some("Old rationale of a persona.".into());
        d.evidence_ids = Some(vec![format!("f-{}-1", d.key)]);
        d.would_change = Some("older".into());
    }
    r
}

fn patch_by(kind: &str, id: &str, ops: Value) -> ReportPatch {
    serde_json::from_value(json!({"ideaId": "golden", "baseVersion": 1,
        "author": {"kind": kind, "id": id}, "reason": "test", "ops": ops}))
    .expect("patch")
}

const RATIONALE: &str = "Meets the band criteria on buyer count.";

fn set(extra: Value) -> Value {
    let mut op = json!({"op": "setScore", "dimension": "market", "score": 6});
    if let (Some(o), Some(e)) = (op.as_object_mut(), extra.as_object()) {
        for (k, v) in e {
            o.insert(k.clone(), v.clone());
        }
    }
    op
}

fn code_of(r: &Report, p: ReportPatch) -> &'static str {
    apply_patch(r, &p).expect_err("must be rejected").code()
}

#[test]
fn l_persona_set_score_rules() {
    let r = base();
    let ok = json!({"rationale": RATIONALE, "evidenceIds": ["f-market-1"]});
    let reject = |extra: Value| code_of(&r, patch_by("persona", "market", json!([set(extra)])));

    assert_eq!(reject(json!({"evidenceIds": ["f-market-1"]})), "invalid");
    assert_eq!(
        reject(json!({"rationale": "too short", "evidenceIds": ["f-market-1"]})),
        "invalid"
    );
    assert_eq!(
        reject(json!({"rationale": "                         ", "evidenceIds": ["f-market-1"]})),
        "invalid"
    );
    assert_eq!(reject(json!({"rationale": RATIONALE})), "ungrounded");
    assert_eq!(
        reject(json!({"rationale": RATIONALE, "evidenceIds": []})),
        "ungrounded"
    );
    assert_eq!(
        reject(json!({"rationale": RATIONALE, "evidenceIds": ["ghost"]})),
        "unknown_target"
    );
    assert_eq!(
        reject(json!({"rationale": RATIONALE, "evidenceIds": ["f-problem-1"]})),
        "ungrounded"
    );
    let thirteen: Vec<String> = (0..13).map(|n| format!("x{n}")).collect();
    assert_eq!(
        reject(json!({"rationale": RATIONALE, "evidenceIds": thirteen})),
        "invalid"
    );
    assert_eq!(
        reject(json!({"rationale": RATIONALE, "evidenceIds": ["f-market-1", "f-market-1"]})),
        "invalid"
    );
    let with_score = |score: f64, manual: bool| {
        let mut op = set(ok.clone());
        op["score"] = json!(score);
        op["manual"] = json!(manual);
        code_of(&r, patch_by("persona", "market", json!([op])))
    };
    assert_eq!(with_score(6.5, false), "out_of_bounds");
    assert_eq!(with_score(0.0, false), "out_of_bounds");
    assert_eq!(with_score(11.0, false), "out_of_bounds");
    assert_eq!(with_score(6.0, true), "invalid");

    let (out, diff, a) = apply_patch_full(
        &r,
        &patch_by("persona", "market", json!([set(json!({
            "rationale": RATIONALE, "evidenceIds": ["f-market-1", "f-market-2"], "wouldChange": "A dataset"}))])),
    )
    .expect("valid persona score");
    let d = &out.dimensions[0];
    assert_eq!(d.score, 6.0);
    assert_eq!(d.rationale.as_deref(), Some(RATIONALE));
    assert_eq!(d.evidence_ids.as_ref().map(Vec::len), Some(2));
    assert_eq!(d.would_change.as_deref(), Some("A dataset"));
    assert_eq!(diff.changed_dims, vec!["market"]);
    assert_eq!(a.model, 2);
    assert_eq!(diff.verdict_before, Verdict::Go);
    close(a.overall, (7.0 * 17.0 + 6.0) / 18.0);
    assert_eq!(diff.confidence_after, a.confidence);
}

#[test]
fn l_evidence_added_later_in_the_same_patch_counts() {
    let r = base();
    let finding = json!({"op": "addFinding", "finding": {"id": "f-market-new", "persona": "market",
        "text": "t", "dimension": "market", "grounding": {"kind": "estimate", "method": "guess"}}});
    let score = set(json!({"rationale": RATIONALE, "evidenceIds": ["f-market-new"]}));
    let (out, ..) = apply_patch_full(
        &r,
        &patch_by("persona", "market", json!([score.clone(), finding.clone()])),
    )
    .expect("accepted");
    assert_eq!(
        out.dimensions[0].evidence_ids,
        Some(vec!["f-market-new".to_string()])
    );
    // Removed again before the end of the patch: unknown.
    let remove = json!({"op": "removeFinding", "findingId": "f-market-new"});
    assert_eq!(
        code_of(
            &r,
            patch_by("persona", "market", json!([finding, score, remove]))
        ),
        "unknown_target"
    );
}

#[test]
fn l_persona_adjust_score_rules() {
    let r = base();
    let adj = |extra: Value| {
        let mut op = json!({"op": "adjustScore", "dimension": "market", "delta": 1});
        if let (Some(o), Some(e)) = (op.as_object_mut(), extra.as_object()) {
            for (k, v) in e {
                o.insert(k.clone(), v.clone());
            }
        }
        op
    };
    let ok = json!({"rationale": RATIONALE, "evidenceIds": ["f-market-1"]});
    let reject = |op: Value| code_of(&r, patch_by("persona", "market", json!([op])));
    assert_eq!(
        reject(adj(
            json!({"delta": 0, "rationale": RATIONALE, "evidenceIds": ["f-market-1"]})
        )),
        "out_of_bounds"
    );
    assert_eq!(
        reject(adj(
            json!({"delta": 2.5, "rationale": RATIONALE, "evidenceIds": ["f-market-1"]})
        )),
        "out_of_bounds"
    );
    assert_eq!(
        reject(adj(
            json!({"delta": 1.5, "rationale": RATIONALE, "evidenceIds": ["f-market-1"]})
        )),
        "out_of_bounds"
    );
    assert_eq!(
        reject(adj(json!({"evidence": "free text only"}))),
        "invalid"
    );
    assert_eq!(
        reject(adj(
            json!({"rationale": RATIONALE, "evidence": "free text"})
        )),
        "ungrounded"
    );
    assert_eq!(
        reject(adj(
            json!({"rationale": RATIONALE, "evidenceIds": ["ghost"]})
        )),
        "unknown_target"
    );
    assert_eq!(
        reject(adj(
            json!({"rationale": RATIONALE, "evidenceIds": ["f-gtm-1"]})
        )),
        "ungrounded"
    );

    let (out, ..) = apply_patch_full(
        &r,
        &patch_by("persona", "market", json!([adj(ok.clone()),])),
    )
    .expect("valid adjust");
    assert_eq!(out.dimensions[0].score, 8.0);
    assert_eq!(out.dimensions[0].rationale.as_deref(), Some(RATIONALE));
    assert_eq!(out.dimensions[0].would_change, None, "absent values clear");
    // Clamped to 1..=10 for personas.
    let mut hi = base();
    hi.dimensions[0].score = 10.0;
    let (out, ..) = apply_patch_full(
        &hi,
        &patch_by(
            "persona",
            "market",
            json!([adj(json!({"delta": 2,
        "rationale": RATIONALE, "evidenceIds": ["f-market-1"]}))]),
        ),
    )
    .expect("clamped");
    assert_eq!(out.dimensions[0].score, 10.0);
    // An unassessed dimension has no score to adjust.
    let mut un = base();
    un.dimensions[0].assessed = Some(false);
    assert_eq!(
        code_of(&un, patch_by("persona", "market", json!([adj(ok)]))),
        "invalid"
    );
}

#[test]
fn l_founder_manual_score_rules() {
    let r = base();
    let manual = |extra: Value| {
        set(json!({"score": 6.5, "manual": true}))
            .as_object()
            .map_or(Value::Null, |o| {
                let mut o = o.clone();
                if let Some(e) = extra.as_object() {
                    for (k, v) in e {
                        o.insert(k.clone(), v.clone());
                    }
                }
                Value::Object(o)
            })
    };
    // No rationale, decimal score: accepted, and the old rationale is cleared.
    let (out, ..) = apply_patch_full(&r, &patch_by("founder", "me", json!([manual(json!({}))])))
        .expect("founder manual score");
    let d = &out.dimensions[0];
    assert_eq!((d.score, d.manual), (6.5, true));
    assert_eq!(
        (&d.rationale, &d.evidence_ids, &d.would_change),
        (&None, &None, &None)
    );
    // Evidence ids are checked when present.
    assert_eq!(
        code_of(
            &r,
            patch_by(
                "founder",
                "me",
                json!([manual(json!({"evidenceIds": ["ghost"]}))])
            )
        ),
        "unknown_target"
    );
    assert_eq!(
        code_of(
            &r,
            patch_by(
                "founder",
                "me",
                json!([manual(json!({"evidenceIds": ["f-gtm-1"]}))])
            )
        ),
        "ungrounded"
    );
    let (out, ..) = apply_patch_full(
        &r,
        &patch_by(
            "founder",
            "me",
            json!([manual(
                json!({"rationale": "mine", "evidenceIds": ["f-market-2"]})
            )]),
        ),
    )
    .expect("founder with evidence");
    assert_eq!(out.dimensions[0].rationale.as_deref(), Some("mine"));
    // Bounds still apply.
    assert_eq!(
        code_of(
            &r,
            patch_by("founder", "me", json!([manual(json!({"score": 10.5}))]))
        ),
        "out_of_bounds"
    );
}

#[test]
fn l_legacy_report_keeps_the_old_adjust_rule() {
    let r = shiftplate();
    let adj = |extra: Value| {
        let mut op = json!({"op": "adjustScore", "dimension": "gtm", "delta": 0.6});
        if let (Some(o), Some(e)) = (op.as_object_mut(), extra.as_object()) {
            for (k, v) in e {
                o.insert(k.clone(), v.clone());
            }
        }
        let mut p = patch_by("persona", "bizdev", json!([op]));
        p.idea_id = "shiftplate".into();
        p
    };
    assert_eq!(code_of(&r, adj(json!({}))), "ungrounded");
    assert_eq!(code_of(&r, adj(json!({"evidence": "  "}))), "ungrounded");
    let (out, ..) = apply_patch_full(&r, &adj(json!({"evidence": "Q&A q4"}))).expect("legacy ok");
    assert!((out.dimensions[7].score - 6.1).abs() < 1e-9);
    // No persona-only rules: decimal delta, no rationale.
    assert_eq!(out.dimensions[7].rationale, None);
    // Evidence ids, when given, are validated even on a legacy report.
    assert_eq!(
        code_of(&r, adj(json!({"evidenceIds": ["ghost"]}))),
        "unknown_target"
    );
}

#[test]
fn op_variants_exist_for_new_fields() {
    let p = patch_by(
        "persona",
        "market",
        json!([set(
            json!({"rationale": RATIONALE, "evidenceIds": ["f-market-1"], "wouldChange": "x"})
        )]),
    );
    assert!(matches!(
        &p.ops[0],
        Op::SetScore {
            rationale: Some(_),
            ..
        }
    ));
}

/// Property: for any scores and evidence the assessment stays inside its bounds.
#[test]
fn property_assessment_invariants() {
    use Ev::{F2, H, L, M};
    let evs = [H, M, L, F2];
    let lenses = ["bootstrapped", "angel", "vc", "grant"];
    let mut seed: u64 = 7;
    let mut next = |n: u64| {
        seed = seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        (seed >> 33) % n
    };
    for _ in 0..400 {
        let mut scores = [None; 9];
        let mut ev = [H; 9];
        for i in 0..9 {
            if next(10) > 0 {
                scores[i] = Some((1 + next(10)) as f64);
            }
            ev[i] = evs[next(4) as usize];
        }
        let r = report(lenses[next(4) as usize], scores, ev);
        let a = assess(&r);
        assert_eq!(a, assess(&r), "deterministic");
        let assessed: Vec<f64> = scores.iter().flatten().copied().collect();
        assert_eq!(a.assessed as usize, assessed.len());
        assert!((0.0..=10.0).contains(&a.overall));
        if let (Some(lo), Some(hi)) = (
            assessed.iter().copied().reduce(f64::min),
            assessed.iter().copied().reduce(f64::max),
        ) {
            assert!(a.overall >= lo - 1e-9 && a.overall <= hi + 1e-9);
        }
        let shares: f64 = a.dimensions.iter().map(|d| d.weight_share).sum();
        assert!((shares - 1.0).abs() < 1e-9);
        match a.verdict {
            Verdict::Go => {
                assert!(a.overall >= 6.5 - 1e-9 && a.dealbreakers.is_empty());
                assert!(a.confidence != ConfidenceLevel::Low);
            }
            Verdict::NoGo => assert!(!a.reasons.is_empty()),
            Verdict::NeedsEvidence => {
                assert_eq!(a.confidence, ConfidenceLevel::Low);
                assert!(a.dealbreakers.is_empty());
            }
            Verdict::Incomplete => assert!(a.assessed < 7),
            Verdict::Conditional => assert!(a.dealbreakers.is_empty()),
        }
        for d in &a.dimensions {
            assert_eq!(d.band.is_some(), d.assessed);
            assert!(d.band.is_none_or(|b| (1..=5).contains(&b)));
        }
        assert!(a.dealbreakers.iter().all(|b| b.score <= 3.0));
        assert!(a.missing_evidence.iter().all(|k| a
            .dimensions
            .iter()
            .any(|d| &d.key == k && d.assessed && d.confidence == ConfidenceLevel::Low)));
    }
}

#[test]
fn l_persona_cannot_adjust_a_founder_score() {
    let r = base();
    let adj = json!({"op": "adjustScore", "dimension": "market", "delta": 1,
        "rationale": RATIONALE, "evidenceIds": ["f-market-1"]});
    // Manual integer score.
    let mut manual = base();
    manual.dimensions[0].manual = true;
    let e = apply_patch(
        &manual,
        &patch_by("persona", "market", json!([adj.clone()])),
    )
    .expect_err("manual score stands");
    assert_eq!(e.code(), "invalid");
    assert!(e.to_string().contains("founder"), "{e}");
    // Non-integer score, even if not flagged manual.
    let mut frac = base();
    frac.dimensions[0].score = 6.5;
    assert_eq!(
        code_of(&frac, patch_by("persona", "market", json!([adj.clone()]))),
        "invalid"
    );
    // The persona path on an ordinary score is unchanged.
    assert!(apply_patch(&r, &patch_by("persona", "market", json!([adj.clone()]))).is_ok());
    // Non-strict (founder) path unchanged: decimal result, manual flag kept.
    let (out, ..) = apply_patch_full(
        &manual,
        &patch_by(
            "founder",
            "me",
            json!([{"op":"adjustScore","dimension":"market","delta":1.5}]),
        ),
    )
    .expect("founder adjust");
    assert_eq!(out.dimensions[0].score, 8.5);
    assert!(out.dimensions[0].manual);
    // A persona setScore on a manual dimension still overwrites it and clears the flag.
    let (out, ..) = apply_patch_full(
        &manual,
        &patch_by(
            "persona",
            "market",
            json!([set(
                json!({"rationale": RATIONALE, "evidenceIds": ["f-market-1"]})
            )]),
        ),
    )
    .expect("setScore unchanged");
    assert!(!out.dimensions[0].manual);
}

#[test]
fn unknown_scoring_model_is_an_error() {
    let mut r = base();
    r.scoring_model = None;
    assert_eq!(
        score_engine::assess(&r).expect("absent is model 1").model,
        1
    );
    r.scoring_model = Some(2);
    assert_eq!(score_engine::assess(&r).expect("model 2").model, 2);
    r.scoring_model = Some(3);
    assert_eq!(score_engine::assess(&r).unwrap_err().code(), "invalid");
    let p = patch_by(
        "persona",
        "market",
        json!([{"op":"setThesis","thesis":"A long enough thesis."}]),
    );
    assert_eq!(code_of(&r, p), "invalid");
}

// ---------- adjustScore adds evidence; setScore replaces ----------

fn est(id: &str) -> Value {
    json!({"id": id, "persona": "market", "text": "t", "dimension": "market",
           "grounding": {"kind": "estimate", "method": "guess"}})
}

fn answer_finding() -> Value {
    let mut f = est("ans");
    f["answer"] = json!({"questionId": "q1", "verdict": "accepted"});
    f
}

fn adjust_by(kind: &str, ids: Option<Vec<&str>>) -> ReportPatch {
    let mut op = json!({"op": "adjustScore", "dimension": "market", "delta": 1});
    if kind == "persona" {
        op["rationale"] = json!(RATIONALE);
    }
    if let Some(ids) = ids {
        op["evidenceIds"] = json!(ids);
    }
    let mut p = patch_by(
        kind,
        if kind == "persona" { "market" } else { "me" },
        json!([op]),
    );
    p.idea_id = "j".into();
    p
}

fn ids_of(r: &Report) -> Vec<String> {
    r.dimensions[0].evidence_ids.clone().unwrap_or_default()
}

#[test]
fn adjust_after_an_answer_keeps_high_confidence() {
    let mut fs = vec![
        cited("a", &[1], None),
        cited("b", &[2], None),
        cited("c", &[3], None),
    ];
    fs.push(answer_finding());
    let r = one_dim_report(fs, Some(vec!["a", "b", "c"]));
    assert_eq!(market_conf(&r), ConfidenceLevel::High);
    let (out, _, a) = apply_patch_full(&r, &adjust_by("persona", Some(vec!["ans"]))).expect("ok");
    assert_eq!(out.dimensions[0].score, 7.0);
    assert_eq!(a.dimensions[0].confidence, ConfidenceLevel::High);
    assert_eq!(ids_of(&out), ["ans", "a", "b", "c"]);
}

#[test]
fn adjust_two_cited_plus_accepted_answer_is_high() {
    let fs = vec![
        cited("a", &[1], None),
        cited("b", &[2], None),
        answer_finding(),
    ];
    let r = one_dim_report(fs, Some(vec!["a", "b"]));
    let (_, _, a) = apply_patch_full(&r, &adjust_by("persona", Some(vec!["ans"]))).expect("ok");
    assert_eq!(a.dimensions[0].confidence, ConfidenceLevel::High);
    assert_eq!(a.dimensions[0].evidence.cited_sources, 2);
}

#[test]
fn adjust_union_order_and_dedup() {
    let fs = vec![
        cited("a", &[1], None),
        cited("b", &[2], None),
        answer_finding(),
    ];
    let r = one_dim_report(fs, Some(vec!["a", "b"]));
    let (out, ..) =
        apply_patch_full(&r, &adjust_by("persona", Some(vec!["ans", "b"]))).expect("ok");
    assert_eq!(ids_of(&out), ["ans", "b", "a"]);
    // Rationale still comes from the op; wouldChange absent clears.
    assert_eq!(out.dimensions[0].rationale.as_deref(), Some(RATIONALE));
    assert_eq!(out.dimensions[0].would_change, None);
}

#[test]
fn adjust_without_ids_keeps_existing_evidence_for_founder() {
    let fs = vec![cited("a", &[1], None), cited("b", &[2], None)];
    let r = one_dim_report(fs, Some(vec!["a", "b"]));
    let (out, ..) = apply_patch_full(&r, &adjust_by("founder", None)).expect("ok");
    assert_eq!(out.dimensions[0].score, 7.0);
    assert_eq!(ids_of(&out), ["a", "b"]);
}

#[test]
fn adjust_cap_keeps_new_ids_then_cited_existing() {
    let mut fs = Vec::new();
    let mut existing: Vec<String> = Vec::new();
    for (i, id) in [
        "e1", "e2", "c1", "e3", "c2", "e4", "e5", "c3", "e6", "e7", "c4",
    ]
    .iter()
    .enumerate()
    {
        fs.push(if id.starts_with('c') {
            cited(id, &[(i % 5 + 1) as u32], None)
        } else {
            est(id)
        });
        existing.push((*id).to_string());
    }
    for id in ["n1", "n2", "n3"] {
        fs.push(est(id));
    }
    let mut r = one_dim_report(fs, None);
    r.dimensions[0].evidence_ids = Some(existing);
    let (out, ..) =
        apply_patch_full(&r, &adjust_by("persona", Some(vec!["n1", "n2", "n3"]))).expect("ok");
    assert_eq!(
        ids_of(&out),
        ["n1", "n2", "n3", "e1", "e2", "c1", "e3", "c2", "e4", "e5", "c3", "c4"]
    );
}

#[test]
fn set_score_still_replaces_evidence() {
    let fs = vec![
        cited("a", &[1], None),
        cited("b", &[2], None),
        answer_finding(),
    ];
    let r = one_dim_report(fs, Some(vec!["a", "b"]));
    let op = json!({"op":"setScore","dimension":"market","score":6,
        "rationale": RATIONALE, "evidenceIds": ["ans"]});
    let mut p = patch_by("persona", "market", json!([op]));
    p.idea_id = "j".into();
    let (out, ..) = apply_patch_full(&r, &p).expect("ok");
    assert_eq!(ids_of(&out), ["ans"]);
}

#[test]
fn adjust_cap_keeps_an_accepted_answer_with_estimate_grounding() {
    // Two cited sources plus one accepted answer is high. The answer's finding
    // has estimate grounding and is listed last of twelve existing ids.
    let mut fs = vec![cited("a", &[1], None), cited("b", &[2], None)];
    let mut existing: Vec<String> = vec!["a".into(), "b".into()];
    for n in 1..=9 {
        let id = format!("e{n}");
        fs.push(est(&id));
        existing.push(id);
    }
    fs.push(answer_finding());
    existing.push("ans".into());
    fs.push(est("n1"));
    let mut r = one_dim_report(fs, None);
    r.dimensions[0].evidence_ids = Some(existing);
    assert_eq!(market_conf(&r), ConfidenceLevel::High);
    let (out, _, a) = apply_patch_full(&r, &adjust_by("persona", Some(vec!["n1"]))).expect("ok");
    // The answer's id stays; the last plain estimate gives way instead.
    assert_eq!(
        ids_of(&out),
        ["n1", "a", "b", "e1", "e2", "e3", "e4", "e5", "e6", "e7", "e8", "ans"]
    );
    assert_eq!(a.dimensions[0].confidence, ConfidenceLevel::High);
    assert_eq!(a.dimensions[0].evidence.accepted_answers, 1);
    assert_eq!(a.dimensions[0].evidence.cited_sources, 2);
}
