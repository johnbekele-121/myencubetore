//! Pure dispatch of `EngineCall` ops (`engine.schema.json`) to the engines.
//!
//! Response envelope: `{"ok": true, "output": …}` or
//! `{"ok": false, "error": {"code": …, "message": …}}`. Shared by
//! `engine-lambda` (services call it) and `engine-wasm` (the browser).

use contracts_types::{
    AssessInput, BuilderGraph, Dimension, EngineCall, EngineOp, IdeaRequirement, Report,
    ReportPatch, Scenario,
};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Debug)]
pub struct EngineError {
    pub code: &'static str,
    pub message: String,
}

impl EngineError {
    fn new(code: &'static str, message: impl ToString) -> Self {
        Self {
            code,
            message: message.to_string(),
        }
    }
}

fn parse<T: DeserializeOwned>(v: Value) -> Result<T, EngineError> {
    serde_json::from_value(v).map_err(|e| EngineError::new("bad_input", e))
}

#[derive(Deserialize)]
struct OverallIn {
    dimensions: Vec<Dimension>,
    #[serde(default = "gate")]
    gate: f64,
}
fn gate() -> f64 {
    6.5
}

#[derive(Deserialize)]
struct PatchIn {
    report: Report,
    patch: ReportPatch,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GraphIn {
    graph: BuilderGraph,
    idea: String,
    scenario: Scenario,
    #[serde(default)]
    finance_derived: Value,
    #[serde(default)]
    use_style: bool,
    /// The idea's own list; absent (or null) = the ontology's list for `idea`.
    #[serde(default)]
    requirements: Option<Vec<IdeaRequirement>>,
}

#[derive(Deserialize)]
struct TextIn {
    text: String,
}

/// Run one op. Pure: same call, same result.
pub fn dispatch(call: EngineCall) -> Result<Value, EngineError> {
    let ont = graph_engine::ontology();
    let to = |v: &dyn erased::Ser| v.to_value();
    match call.op {
        EngineOp::ScoreOverall => {
            let i: OverallIn = parse(call.input)?;
            Ok(to(&score_engine::summarize(&i.dimensions, i.gate)))
        }
        EngineOp::ScoreAssess => {
            let i: AssessInput = parse(call.input)?;
            let a = score_engine::assess(&i.report).map_err(|e| EngineError::new(e.code(), &e))?;
            Ok(to(&a))
        }
        EngineOp::ScoreApplyPatch => {
            let i: PatchIn = parse(call.input)?;
            let (report, diff, assessment) = score_engine::apply_patch_full(&i.report, &i.patch)
                .map_err(|e| EngineError::new(e.code(), &e))?;
            Ok(json!({"report": report, "diff": diff, "assessment": assessment}))
        }
        EngineOp::GraphCoverage | EngineOp::GraphFounderFit => {
            let i: GraphIn = parse(call.input)?;
            let own = i.requirements.as_deref();
            let reqs = graph_engine::requirements_for(ont, &i.idea, &i.scenario, own)
                .map_err(|e| EngineError::new(e.code(), e))?;
            let rows = graph_engine::coverage(ont, &i.graph, &reqs);
            let fit = graph_engine::founder_fit(&rows, &reqs, &i.graph);
            let mut out = if call.op == EngineOp::GraphFounderFit {
                json!({"founderFit": fit})
            } else {
                let ctx =
                    graph_engine::agent_context(&i.graph, &rows, i.finance_derived, i.use_style);
                json!({"rows": rows, "founderFit": fit, "agentContext": ctx})
            };
            if own.is_some() {
                out["requirementsSource"] = json!("idea");
            }
            Ok(out)
        }
        EngineOp::GraphCapabilities => Ok(json!({"capabilities": graph_engine::capabilities(ont)})),
        EngineOp::FinancePlan => {
            let i: finance_engine::FinanceInput = parse(call.input)?;
            Ok(to(&finance_engine::plan(&i)))
        }
        EngineOp::FinanceUnitEconomics => {
            let i: finance_engine::UnitEconomicsInput = parse(call.input)?;
            let o =
                finance_engine::unit_economics(&i).map_err(|e| EngineError::new(e.code(), e))?;
            Ok(to(&o))
        }
        EngineOp::SearchQuery => {
            let i: search_engine::Query = parse(call.input)?;
            Ok(json!({"hits": search_engine::search(&i)}))
        }
        EngineOp::SensitivityFilter => {
            let i: TextIn = parse(call.input)?;
            Ok(to(&sensitivity::filter(&i.text)))
        }
    }
}

/// JSON in, envelope out. Never panics on bad input.
pub fn dispatch_value(v: Value) -> Value {
    match serde_json::from_value::<EngineCall>(v) {
        Err(e) => json!({"ok": false, "error": {"code": "bad_call", "message": e.to_string()}}),
        Ok(call) => match dispatch(call) {
            Ok(output) => json!({"ok": true, "output": output}),
            Err(e) => json!({"ok": false, "error": {"code": e.code, "message": e.message}}),
        },
    }
}

/// String wrapper used by the WASM binding.
pub fn dispatch_json(s: &str) -> String {
    let v = serde_json::from_str(s).unwrap_or(Value::Null);
    dispatch_value(v).to_string()
}

mod erased {
    use serde::Serialize;
    use serde_json::Value;

    /// Object-safe "serialize to Value" so `dispatch` can share one helper.
    pub trait Ser {
        fn to_value(&self) -> Value;
    }
    impl<T: Serialize> Ser for T {
        fn to_value(&self) -> Value {
            serde_json::to_value(self).unwrap_or(Value::Null)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_op_round_trips_through_the_envelope() {
        let dims = json!([{"key":"gtm","label":"GTM","weight":1.0,"score":7.0,"owner":"bizdev"}]);
        let r = dispatch_value(json!({"op":"score.overall","input":{"dimensions":dims}}));
        assert_eq!(r["ok"], true);
        assert_eq!(r["output"]["verdict"], "go");
        assert_eq!(r["output"]["assessed"], 1);
        assert_eq!(r["output"]["total"], 1);

        let r = dispatch_value(
            json!({"op":"sensitivity.filter","input":{"text":"I build APIs. I feel stressed."}}),
        );
        assert_eq!(r["output"]["kept"].as_array().unwrap().len(), 1);

        let r = dispatch_value(json!({"op":"search.query","input":{"query":"break-even",
            "corpus":[{"anchor":"kpi:breakeven","label":"Break-even","text":"break-even sites"}]}}));
        assert_eq!(r["output"]["hits"][0]["anchor"], "kpi:breakeven");

        let r = dispatch_value(
            json!({"op":"finance.plan","input":{"netMonthlyPln":8000,"expensesMonthlyPln":5000,
            "startupBudgetPln":0,"reservePln":0,"items":[]}}),
        );
        assert_eq!(r["output"]["surplusPln"], 3000);

        let graph = json!({"userId":"u","version":1,"nodes":[{"id":"s_py","type":"Skill","label":"Python","level":3,
            "tier":"profile","conf":"high","status":"confirmed","src":"t"}],"edges":[]});
        let r = dispatch_value(
            json!({"op":"graph.coverage","input":{"graph":graph,"idea":"shiftplate",
            "scenario":{"market":"PL","funding":"bootstrapped"}}}),
        );
        assert_eq!(r["ok"], true, "{r}");
        assert!(r["output"]["rows"].as_array().unwrap().len() >= 14);
    }

    #[test]
    fn capabilities_op_and_default_idea() {
        let r = dispatch_value(json!({"op":"graph.capabilities","input":{}}));
        assert_eq!(r["ok"], true, "{r}");
        assert!(r["output"]["capabilities"]["product_eng"].is_string());
        let graph = json!({"userId":"u","version":1,"nodes":[],"edges":[]});
        let r = dispatch_value(
            json!({"op":"graph.coverage","input":{"graph":graph,"idea":"brand-new-idea",
            "scenario":{"market":"DE","funding":"vc"}}}),
        );
        assert_eq!(r["ok"], true, "{r}");
        assert!(r["output"]["rows"].as_array().unwrap().len() >= 9);
    }

    #[test]
    fn coverage_takes_the_ideas_own_requirements() {
        let graph = json!({"userId":"u","version":1,"edges":[],"nodes":[{"id":"x_dev","type":"Skill",
            "label":"Synthetic skill","level":3,"tier":"profile","conf":"high","status":"confirmed","src":"t",
            "props":{"capabilities":["product_eng"]}}]});
        let want = |c: &str, l: &str, crit: bool| json!({"capability":c,"level":l,"critical":crit,"reason":"synthetic"});
        let list = json!([
            want("product_eng", "proven", true),
            want("design", "working", false),
            want("cloud", "working", false)
        ]);
        let base = json!({"graph":graph,"idea":"some-idea","scenario":{"market":"DE","funding":"bootstrapped"}});
        let mut with = base.clone();
        with["requirements"] = list.clone();

        for op in ["graph.coverage", "graph.founderFit"] {
            let plain = dispatch_value(json!({"op":op,"input":base}));
            assert_eq!(plain["output"]["founderFit"], 4.2, "{plain}");
            assert!(plain["output"].get("requirementsSource").is_none());
            // an explicit null is the same as absent, byte for byte
            let mut nulled = base.clone();
            nulled["requirements"] = Value::Null;
            assert_eq!(
                dispatch_value(json!({"op":op,"input":nulled})).to_string(),
                plain.to_string()
            );
            let own = dispatch_value(json!({"op":op,"input":with}));
            assert_eq!(own["output"]["founderFit"], 8.0, "{own}");
            assert_eq!(own["output"]["requirementsSource"], "idea");
        }
        let rows = dispatch_value(json!({"op":"graph.coverage","input":with}));
        assert_eq!(rows["output"]["rows"].as_array().unwrap().len(), 3);

        with["requirements"] = json!([want("legal", "strong", true)]);
        let r = dispatch_value(json!({"op":"graph.coverage","input":with}));
        assert_eq!(r["error"]["code"], "bad_requirements", "{r}");
        let mut unknown = list;
        unknown[0]["capability"] = json!("telepathy");
        with["requirements"] = unknown;
        let r = dispatch_value(json!({"op":"graph.coverage","input":with}));
        assert_eq!(r["error"]["code"], "bad_input", "{r}");
        assert!(r["error"]["message"]
            .as_str()
            .unwrap()
            .contains("telepathy"));
    }

    #[test]
    fn errors_are_envelopes() {
        assert_eq!(
            dispatch_value(json!({"op":"nope","input":{}}))["error"]["code"],
            "bad_call"
        );
        assert_eq!(
            dispatch_value(json!({"op":"score.overall","input":{}}))["error"]["code"],
            "bad_input"
        );
        assert!(dispatch_json("not json").contains("bad_call"));
    }

    #[test]
    fn overall_reports_incomplete_and_assessed_counts() {
        let dim = |k: &str, score: f64, assessed: Option<bool>| {
            let mut d = json!({"key":k,"label":k,"weight":1.0,"score":score,"owner":"cfo"});
            if let Some(a) = assessed {
                d["assessed"] = json!(a);
            }
            d
        };
        // 3 of 4 assessed is enough: ceil(4 * 3 / 4) = 3.
        let dims = json!([
            dim("a", 8.0, Some(true)),
            dim("b", 6.0, None),
            dim("c", 7.0, Some(true)),
            dim("d", 5.0, Some(false))
        ]);
        let r = dispatch_value(json!({"op":"score.overall","input":{"dimensions":dims}}));
        assert_eq!(r["output"]["overall"], 7.0);
        assert_eq!(r["output"]["verdict"], "go");
        assert_eq!(r["output"]["assessed"], 3);
        assert_eq!(r["output"]["total"], 4);
        // 2 of 4 is not.
        let dims = json!([
            dim("a", 8.0, Some(true)),
            dim("b", 6.0, Some(false)),
            dim("c", 7.0, Some(true)),
            dim("d", 5.0, Some(false))
        ]);
        let r = dispatch_value(json!({"op":"score.overall","input":{"dimensions":dims}}));
        assert_eq!(r["output"]["overall"], 7.5);
        assert_eq!(r["output"]["verdict"], "incomplete");
        assert_eq!(r["output"]["assessed"], 2);
    }

    #[test]
    fn unit_economics_op() {
        let r = dispatch_value(json!({"op":"finance.unitEconomics","input":{
            "currency":"USD","unitPrice":50,"unitVariableCost":10,"customers":300,
            "cacPerCustomer":100,"monthlyChurn":0.05,"fixedCostsMonthly":6000,"label":"base"}}));
        assert_eq!(r["ok"], true, "{r}");
        assert_eq!(r["output"]["ltv"], 800.0);
        assert_eq!(r["output"]["ltvToCac"], 8.0);
        assert_eq!(r["output"]["breakEvenCustomers"], 150);
        assert_eq!(r["output"]["label"], "base");
        assert_eq!(r["output"]["warnings"], json!([]));
        let r = dispatch_value(json!({"op":"finance.unitEconomics","input":{
            "currency":"USD","unitPrice":0,"unitVariableCost":10,"customers":3,
            "cacPerCustomer":1,"monthlyChurn":0.05,"fixedCostsMonthly":1}}));
        assert_eq!(r["error"]["code"], "bad_input");
        let r = dispatch_value(json!({"op":"finance.unitEconomics","input":{"currency":"USD"}}));
        assert_eq!(r["error"]["code"], "bad_input");
    }

    fn assess_report() -> Value {
        // Golden case C of ADR-0002: well-evidenced weak idea, bootstrapped lens.
        let scores = [8.0, 9.0, 3.0, 8.0, 8.0, 9.0, 8.0, 9.0, 8.0];
        let keys = [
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
        let dims: Vec<Value> = keys
            .iter()
            .zip(scores)
            .map(|(k, s)| json!({"key":k,"label":k,"weight":1.0,"score":s,"owner":"cfo"}))
            .collect();
        let findings: Vec<Value> = keys
            .iter()
            .flat_map(|k| {
                (1..=3).map(move |n| {
                    json!({"id":format!("f-{k}-{n}"),"persona":"intel","text":"t","dimension":k,
                           "grounding":{"kind":"cited","sourceIds":[n]}})
                })
            })
            .collect();
        let sources: Vec<Value> = (1..=3)
            .map(
                |n| json!({"id":n,"title":"s","publisher":"p","kind":"docs","url":"https://x.dev"}),
            )
            .collect();
        json!({"ideaId":"golden","version":1,"scoringModel":2,
            "scenario":{"market":"US","funding":"bootstrapped"},"thesis":"A thesis that is long.",
            "dimensions":dims,"findings":findings,"assumptions":[],"sources":sources,
            "createdAt":"2026-12-26T00:00:00Z"})
    }

    #[test]
    fn score_assess_op_returns_the_assessment() {
        let r = dispatch_value(json!({"op":"score.assess","input":{"report":assess_report()}}));
        assert_eq!(r["ok"], true, "{r}");
        let o = &r["output"];
        assert_eq!(o["model"], 2);
        assert_eq!(o["verdict"], "no-go");
        assert_eq!(o["confidence"], "high");
        assert_eq!(o["lens"], "bootstrapped");
        assert!((o["overall"].as_f64().unwrap_or(0.0) - 137.0 / 18.0).abs() < 1e-9);
        assert_eq!(o["dealbreakers"][0]["dimension"], "customer");
        assert_eq!(o["dimensions"].as_array().map(Vec::len), Some(9));
        // Unknown input fields and a missing report are bad input.
        let bad =
            dispatch_value(json!({"op":"score.assess","input":{"report":assess_report(),"x":1}}));
        assert_eq!(bad["error"]["code"], "bad_input");
        let bad = dispatch_value(json!({"op":"score.assess","input":{}}));
        assert_eq!(bad["error"]["code"], "bad_input");
    }

    #[test]
    fn apply_patch_returns_report_diff_and_assessment() {
        let patch = json!({"ideaId":"golden","baseVersion":1,
            "author":{"kind":"persona","id":"cfo"},"reason":"t","ops":[
            {"op":"setScore","dimension":"customer","score":7,
             "rationale":"Meets the band criteria on pull.","evidenceIds":["f-customer-1"]}]});
        let r = dispatch_value(
            json!({"op":"score.applyPatch","input":{"report":assess_report(),"patch":patch}}),
        );
        assert_eq!(r["ok"], true, "{r}");
        let o = &r["output"];
        assert_eq!(o["report"]["version"], 2);
        assert_eq!(
            o["report"]["dimensions"][2]["rationale"],
            "Meets the band criteria on pull."
        );
        assert_eq!(o["diff"]["verdictBefore"], "no-go");
        assert_eq!(o["diff"]["verdictAfter"], "go");
        assert_eq!(o["diff"]["confidenceBefore"], "high");
        assert_eq!(o["assessment"]["verdict"], "go");
        let bad = json!({"ideaId":"golden","baseVersion":1,"author":{"kind":"persona","id":"cfo"},
            "reason":"t","ops":[{"op":"setScore","dimension":"customer","score":7}]});
        let r = dispatch_value(
            json!({"op":"score.applyPatch","input":{"report":assess_report(),"patch":bad}}),
        );
        assert_eq!(r["error"]["code"], "invalid");
    }

    #[test]
    fn score_assess_rejects_an_unknown_scoring_model() {
        let mut rep = assess_report();
        rep["scoringModel"] = json!(3);
        let r = dispatch_value(json!({"op":"score.assess","input":{"report":rep}}));
        assert_eq!(r["error"]["code"], "invalid");
    }
}
