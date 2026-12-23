//! Founder cash flow and pilot funding paths, and venture unit economics.
//!
//! The personal funding plan keeps money as integer PLN (`i64`). The unit
//! economics op works in one stated currency with `f64` ratios, all checked
//! finite before they leave.

use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Reserve target in months of living expenses.
pub const RESERVE_MONTHS: i64 = 3;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BudgetItem {
    pub label: String,
    pub pln: i64,
    /// Core items make up the lean path; others can be deferred.
    pub core: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FinanceInput {
    pub net_monthly_pln: i64,
    /// `None` when the builder hasn't confirmed expenses; 70% of net is assumed.
    pub expenses_monthly_pln: Option<i64>,
    pub startup_budget_pln: i64,
    pub reserve_pln: i64,
    pub items: Vec<BudgetItem>,
    /// Monthly site fee for the "paid pilot first" path.
    #[serde(default = "default_pilot_fee")]
    pub paid_pilot_monthly_pln: i64,
}

fn default_pilot_fee() -> i64 {
    1200
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Path {
    pub name: &'static str,
    pub cash_need_pln: i64,
    /// Months until the need is funded; `None` if it never is at the current surplus.
    pub months: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FinancePlan {
    pub expenses_pln: i64,
    pub expenses_confirmed: bool,
    pub surplus_pln: i64,
    pub reserve_target_pln: i64,
    pub to_reserve_pln: i64,
    pub to_venture_pln: i64,
    pub total_pln: i64,
    pub lean_pln: i64,
    pub paths: Vec<Path>,
}

/// Round to the nearest 100.
fn round100(x: i64) -> i64 {
    (x + 50).div_euclid(100) * 100
}

/// Months to save `need - budget` at `per_month`; 0 if already funded.
fn months_to(need: i64, budget: i64, per_month: i64) -> Option<i64> {
    let gap = need - budget;
    if gap <= 0 {
        Some(0)
    } else if per_month <= 0 {
        None
    } else {
        Some((gap + per_month - 1) / per_month)
    }
}

/// Reserve first: half the surplus goes to the reserve until it reaches
/// three months of expenses, the rest to the venture.
pub fn plan(i: &FinanceInput) -> FinancePlan {
    let (exp, confirmed) = match i.expenses_monthly_pln {
        Some(e) => (e, true),
        None => (round100(i.net_monthly_pln * 7 / 10), false),
    };
    let surplus = (i.net_monthly_pln - exp).max(0);
    let target = exp * RESERVE_MONTHS;
    let to_reserve = if i.reserve_pln >= target {
        0
    } else {
        (surplus + 1) / 2
    };
    let to_venture = surplus - to_reserve;
    let total: i64 = i.items.iter().map(|x| x.pln).sum();
    let lean: i64 = i.items.iter().filter(|x| x.core).map(|x| x.pln).sum();
    let b = i.startup_budget_pln;
    FinancePlan {
        expenses_pln: exp,
        expenses_confirmed: confirmed,
        surplus_pln: surplus,
        reserve_target_pln: target,
        to_reserve_pln: to_reserve,
        to_venture_pln: to_venture,
        total_pln: total,
        lean_pln: lean,
        paths: vec![
            Path {
                name: "lean",
                cash_need_pln: lean,
                months: months_to(lean, b, to_venture),
            },
            Path {
                name: "paid-pilot",
                cash_need_pln: lean,
                months: months_to(lean, b, to_venture + i.paid_pilot_monthly_pln),
            },
            Path {
                name: "full",
                cash_need_pln: total,
                months: months_to(total, b, to_venture),
            },
        ],
    }
}

// ---------- unit economics ----------

const MAX_MONEY: f64 = 1e12;
const MAX_CUSTOMERS: u64 = 1_000_000_000;
const MAX_UNITS: f64 = 1e9;
const MAX_LABEL: usize = 80;
/// Largest break-even count we report (2^53 is the last exact integer in f64).
const MAX_BREAK_EVEN: f64 = 9_007_199_254_740_992.0;

fn default_units() -> f64 {
    1.0
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UnitEconomicsInput {
    pub currency: String,
    pub unit_price: f64,
    pub unit_variable_cost: f64,
    pub customers: u64,
    pub cac_per_customer: f64,
    pub monthly_churn: f64,
    pub fixed_costs_monthly: f64,
    #[serde(default = "default_units")]
    pub units_per_customer_monthly: f64,
    #[serde(default)]
    pub upfront_capex: f64,
    #[serde(default)]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Warning {
    NegativeContribution,
    LtvBelowCac,
    LtvBelow3xCac,
    HighChurn,
    BelowBreakEven,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnitEconomicsOutput {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub currency: String,
    pub contribution_per_unit: f64,
    pub contribution_margin_pct: f64,
    pub contribution_per_customer_monthly: f64,
    pub customer_lifetime_months: f64,
    pub ltv: f64,
    pub ltv_to_cac: Option<f64>,
    pub cac_payback_months: Option<f64>,
    pub break_even_customers: Option<u64>,
    pub monthly_profit_at_volume: f64,
    pub capex_payback_months: Option<f64>,
    pub warnings: Vec<Warning>,
}

#[derive(Debug, Error, PartialEq)]
pub enum FinanceError {
    #[error("{field} {reason}")]
    BadInput {
        field: &'static str,
        reason: &'static str,
    },
}

impl FinanceError {
    /// Stable machine code for API responses.
    pub fn code(&self) -> &'static str {
        "bad_input"
    }
}

fn bad(field: &'static str, reason: &'static str) -> FinanceError {
    FinanceError::BadInput { field, reason }
}

/// `0 <= x <= MAX_MONEY`; NaN fails.
fn money(field: &'static str, x: f64) -> Result<(), FinanceError> {
    if (0.0..=MAX_MONEY).contains(&x) {
        Ok(())
    } else {
        Err(bad(field, "must be between 0 and 1e12"))
    }
}

fn finite(field: &'static str, x: f64) -> Result<f64, FinanceError> {
    if x.is_finite() {
        Ok(x)
    } else {
        Err(bad(field, "result is out of range"))
    }
}

fn validate(i: &UnitEconomicsInput) -> Result<(), FinanceError> {
    let c = i.currency.as_bytes();
    if c.len() != 3 || !c.iter().all(u8::is_ascii_uppercase) {
        return Err(bad("currency", "must be a 3-letter ISO 4217 code"));
    }
    if !(i.unit_price > 0.0 && i.unit_price <= MAX_MONEY) {
        return Err(bad("unitPrice", "must be above 0 and at most 1e12"));
    }
    money("unitVariableCost", i.unit_variable_cost)?;
    if i.customers > MAX_CUSTOMERS {
        return Err(bad("customers", "must be at most 1e9"));
    }
    money("cacPerCustomer", i.cac_per_customer)?;
    if !(i.monthly_churn > 0.0 && i.monthly_churn <= 1.0) {
        return Err(bad("monthlyChurn", "must be above 0 and at most 1"));
    }
    money("fixedCostsMonthly", i.fixed_costs_monthly)?;
    if !(i.units_per_customer_monthly > 0.0 && i.units_per_customer_monthly <= MAX_UNITS) {
        return Err(bad(
            "unitsPerCustomerMonthly",
            "must be above 0 and at most 1e9",
        ));
    }
    money("upfrontCapex", i.upfront_capex)?;
    if let Some(l) = &i.label {
        if l.chars().count() > MAX_LABEL {
            return Err(bad("label", "must be at most 80 characters"));
        }
    }
    Ok(())
}

/// Venture unit economics for one scenario. Pure arithmetic; every number in
/// the output is finite.
pub fn unit_economics(i: &UnitEconomicsInput) -> Result<UnitEconomicsOutput, FinanceError> {
    validate(i)?;
    let contribution = i.unit_price - i.unit_variable_cost;
    let margin_pct = finite("contributionMarginPct", contribution / i.unit_price * 100.0)?;
    let per_customer = finite(
        "contributionPerCustomerMonthly",
        contribution * i.units_per_customer_monthly,
    )?;
    let lifetime = finite("customerLifetimeMonths", 1.0 / i.monthly_churn)?;
    let ltv = finite("ltv", per_customer * lifetime)?;
    let cac = i.cac_per_customer;
    let ltv_to_cac = if cac > 0.0 {
        Some(finite("ltvToCac", ltv / cac)?)
    } else {
        None
    };
    let (cac_payback, break_even) = if per_customer > 0.0 {
        let be = (i.fixed_costs_monthly / per_customer).ceil();
        if !(0.0..=MAX_BREAK_EVEN).contains(&be) {
            return Err(bad("breakEvenCustomers", "result is out of range"));
        }
        (
            Some(finite("cacPaybackMonths", cac / per_customer)?),
            // be is a whole number in 0..=2^53, so the cast is exact.
            Some(be as u64),
        )
    } else {
        (None, None)
    };
    let profit = finite(
        "monthlyProfitAtVolume",
        i.customers as f64 * per_customer - i.fixed_costs_monthly,
    )?;
    let capex_payback = if i.upfront_capex > 0.0 && profit > 0.0 {
        Some(finite("capexPaybackMonths", i.upfront_capex / profit)?)
    } else {
        None
    };

    let mut warnings = Vec::new();
    if contribution < 0.0 {
        warnings.push(Warning::NegativeContribution);
    }
    if ltv < cac {
        warnings.push(Warning::LtvBelowCac);
    }
    if ltv < 3.0 * cac {
        warnings.push(Warning::LtvBelow3xCac);
    }
    if i.monthly_churn > 0.1 {
        warnings.push(Warning::HighChurn);
    }
    if break_even.is_some_and(|b| i.customers < b) {
        warnings.push(Warning::BelowBreakEven);
    }

    Ok(UnitEconomicsOutput {
        label: i.label.clone(),
        currency: i.currency.clone(),
        contribution_per_unit: contribution,
        contribution_margin_pct: margin_pct,
        contribution_per_customer_monthly: per_customer,
        customer_lifetime_months: lifetime,
        ltv,
        ltv_to_cac,
        cac_payback_months: cac_payback,
        break_even_customers: break_even,
        monthly_profit_at_volume: profit,
        capex_payback_months: capex_payback,
        warnings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input(exp: Option<i64>, reserve: i64) -> FinanceInput {
        let it = |l: &str, p, c| BudgetItem {
            label: l.into(),
            pln: p,
            core: c,
        };
        FinanceInput {
            net_monthly_pln: 8000,
            expenses_monthly_pln: exp,
            startup_budget_pln: 10_000,
            reserve_pln: reserve,
            items: vec![
                it("legal review", 4000, true),
                it("design", 6000, false),
                it("company + share capital", 5350, true),
                it("insurance", 2500, true),
                it("locker", 3000, false),
            ],
            paid_pilot_monthly_pln: 1200,
        }
    }

    #[test]
    fn assumed_expenses_and_reserve_first() {
        let p = plan(&input(None, 0));
        assert_eq!(p.expenses_pln, 5600);
        assert!(!p.expenses_confirmed);
        assert_eq!(p.surplus_pln, 2400);
        assert_eq!(p.to_reserve_pln, 1200);
        assert_eq!(p.to_venture_pln, 1200);
        assert_eq!(p.lean_pln, 11_850);
        assert_eq!(p.total_pln, 20_850);
        assert_eq!(p.paths[0].months, Some(2)); // 1850 / 1200 → 2
        assert_eq!(p.paths[1].months, Some(1));
        assert_eq!(p.paths[2].months, Some(10)); // 10850 / 1200 → 10
    }

    #[test]
    fn full_reserve_sends_everything_to_venture() {
        let p = plan(&input(Some(5000), 15_000));
        assert_eq!(p.to_reserve_pln, 0);
        assert_eq!(p.to_venture_pln, 3000);
    }

    #[test]
    fn no_surplus_never_funds() {
        let p = plan(&input(Some(9000), 0));
        assert_eq!(p.surplus_pln, 0);
        assert_eq!(p.paths[0].months, None);
        assert_eq!(p.paths[1].months, Some(2)); // pilot fee alone: 1850 / 1200
    }

    fn ue(v: serde_json::Value) -> UnitEconomicsInput {
        serde_json::from_value(v).unwrap()
    }

    fn base() -> serde_json::Value {
        serde_json::json!({"currency":"USD","unitPrice":50.0,"unitVariableCost":10.0,
            "customers":300,"cacPerCustomer":100.0,"monthlyChurn":0.05,
            "fixedCostsMonthly":6000.0})
    }

    fn with(k: &str, v: serde_json::Value) -> UnitEconomicsInput {
        let mut b = base();
        b[k] = v;
        ue(b)
    }

    fn close(a: f64, b: f64) {
        assert!((a - b).abs() < 1e-9, "{a} != {b}");
    }

    #[test]
    fn unit_economics_golden_base_case() {
        let o = unit_economics(&ue(base())).unwrap();
        close(o.contribution_per_unit, 40.0);
        close(o.contribution_margin_pct, 80.0);
        close(o.contribution_per_customer_monthly, 40.0);
        close(o.customer_lifetime_months, 20.0);
        close(o.ltv, 800.0);
        close(o.ltv_to_cac.unwrap(), 8.0);
        close(o.cac_payback_months.unwrap(), 2.5);
        assert_eq!(o.break_even_customers, Some(150));
        close(o.monthly_profit_at_volume, 6000.0); // 300 * 40 - 6000
        assert_eq!(o.capex_payback_months, None); // capex 0
        assert!(o.warnings.is_empty());
        assert_eq!(o.label, None);
        let j = serde_json::to_value(&o).unwrap();
        assert!(j.get("label").is_none());
        assert_eq!(j["breakEvenCustomers"], 150);
    }

    #[test]
    fn unit_economics_units_capex_and_label() {
        let mut v = base();
        v["unitsPerCustomerMonthly"] = 2.5.into();
        v["upfrontCapex"] = 30_000.0.into();
        v["label"] = "base".into();
        let o = unit_economics(&ue(v)).unwrap();
        close(o.contribution_per_customer_monthly, 100.0);
        close(o.ltv, 2000.0);
        close(o.cac_payback_months.unwrap(), 1.0);
        assert_eq!(o.break_even_customers, Some(60));
        close(o.monthly_profit_at_volume, 24_000.0);
        close(o.capex_payback_months.unwrap(), 1.25);
        assert_eq!(o.label.as_deref(), Some("base"));
    }

    #[test]
    fn break_even_rounds_up() {
        // 6000 / 40 = 150 exactly; 6001 / 40 = 150.025 -> 151
        let o = unit_economics(&with("fixedCostsMonthly", 6001.0.into())).unwrap();
        assert_eq!(o.break_even_customers, Some(151));
        assert!(o.warnings.is_empty()); // 300 customers are above 151
    }

    #[test]
    fn zero_cac_has_no_ratio_and_zero_payback() {
        let o = unit_economics(&with("cacPerCustomer", 0.0.into())).unwrap();
        assert_eq!(o.ltv_to_cac, None);
        close(o.cac_payback_months.unwrap(), 0.0);
        assert!(o.warnings.is_empty());
    }

    #[test]
    fn negative_contribution() {
        let mut v = base();
        v["unitVariableCost"] = 60.0.into();
        let o = unit_economics(&ue(v)).unwrap();
        close(o.contribution_per_unit, -10.0);
        close(o.contribution_margin_pct, -20.0);
        close(o.ltv, -200.0);
        assert_eq!(o.cac_payback_months, None);
        assert_eq!(o.break_even_customers, None);
        close(o.monthly_profit_at_volume, -9000.0); // 300 * -10 - 6000
        assert_eq!(o.capex_payback_months, None);
        assert_eq!(
            o.warnings,
            vec![
                Warning::NegativeContribution,
                Warning::LtvBelowCac,
                Warning::LtvBelow3xCac
            ]
        );
    }

    #[test]
    fn zero_contribution_has_no_payback_or_break_even() {
        let o = unit_economics(&with("unitVariableCost", 50.0.into())).unwrap();
        close(o.contribution_per_unit, 0.0);
        close(o.ltv, 0.0);
        assert_eq!(o.cac_payback_months, None);
        assert_eq!(o.break_even_customers, None);
        assert!(o.warnings.contains(&Warning::LtvBelowCac));
        assert!(!o.warnings.contains(&Warning::NegativeContribution));
    }

    #[test]
    fn zero_fixed_costs_break_even_zero() {
        let o = unit_economics(&with("fixedCostsMonthly", 0.0.into())).unwrap();
        assert_eq!(o.break_even_customers, Some(0));
        close(o.monthly_profit_at_volume, 12_000.0);
        let mut v = base();
        v["fixedCostsMonthly"] = 0.0.into();
        v["customers"] = 0.into();
        let o = unit_economics(&ue(v)).unwrap();
        // Zero fixed costs means break-even at 0, and 0 is not below 0.
        assert_eq!(o.break_even_customers, Some(0));
        assert!(o.warnings.is_empty());
    }

    #[test]
    fn churn_one_means_one_month_lifetime() {
        let o = unit_economics(&with("monthlyChurn", 1.0.into())).unwrap();
        close(o.customer_lifetime_months, 1.0);
        close(o.ltv, 40.0);
        close(o.ltv_to_cac.unwrap(), 0.4);
        assert_eq!(
            o.warnings,
            vec![
                Warning::LtvBelowCac,
                Warning::LtvBelow3xCac,
                Warning::HighChurn
            ]
        );
    }

    #[test]
    fn three_x_rule_and_high_churn_boundaries() {
        // churn 0.1 is not "high"; ltv 400, cac 100 -> 4x: no 3x warning
        let o = unit_economics(&with("monthlyChurn", 0.1.into())).unwrap();
        assert!(!o.warnings.contains(&Warning::HighChurn));
        close(o.ltv, 400.0);
        assert!(o.warnings.is_empty());
        // ltv 400, cac 150 -> 2.67x: below 3x but not below 1x
        let mut v = base();
        v["monthlyChurn"] = 0.1.into();
        v["cacPerCustomer"] = 150.0.into();
        let o = unit_economics(&ue(v)).unwrap();
        assert_eq!(o.warnings, vec![Warning::LtvBelow3xCac]);
        // ltv exactly 3x cac is not below
        let mut v = base();
        v["monthlyChurn"] = 0.1.into();
        v["cacPerCustomer"] = (400.0f64 / 3.0).into();
        let o = unit_economics(&ue(v)).unwrap();
        assert_eq!(
            o.warnings.contains(&Warning::LtvBelow3xCac),
            400.0 < 3.0 * (400.0f64 / 3.0)
        );
    }

    #[test]
    fn below_break_even_warning() {
        let o = unit_economics(&with("customers", 100.into())).unwrap();
        assert_eq!(o.warnings, vec![Warning::BelowBreakEven]);
        close(o.monthly_profit_at_volume, -2000.0);
        assert_eq!(o.capex_payback_months, None);
        // exactly at break-even is not below
        let o = unit_economics(&with("customers", 150.into())).unwrap();
        assert!(o.warnings.is_empty());
        close(o.monthly_profit_at_volume, 0.0);
    }

    #[test]
    fn capex_payback_needs_positive_profit() {
        let mut v = base();
        v["upfrontCapex"] = 12_000.0.into();
        let o = unit_economics(&ue(v.clone())).unwrap();
        close(o.capex_payback_months.unwrap(), 2.0);
        v["customers"] = 150.into(); // profit exactly 0
        assert_eq!(unit_economics(&ue(v)).unwrap().capex_payback_months, None);
    }

    #[test]
    fn defaults_and_unknown_fields() {
        let i = ue(base());
        assert_eq!(i.units_per_customer_monthly, 1.0);
        assert_eq!(i.upfront_capex, 0.0);
        let mut v = base();
        v["bogus"] = 1.into();
        assert!(serde_json::from_value::<UnitEconomicsInput>(v).is_err());
    }

    #[test]
    fn bad_inputs_are_errors_not_panics() {
        let cases = [
            ("currency", serde_json::json!("usd")),
            ("currency", serde_json::json!("USDX")),
            ("unitPrice", serde_json::json!(0.0)),
            ("unitPrice", serde_json::json!(-1.0)),
            ("unitPrice", serde_json::json!(2e12)),
            ("unitVariableCost", serde_json::json!(-0.01)),
            ("customers", serde_json::json!(2_000_000_000u64)),
            ("cacPerCustomer", serde_json::json!(-1.0)),
            ("monthlyChurn", serde_json::json!(0.0)),
            ("monthlyChurn", serde_json::json!(1.01)),
            ("fixedCostsMonthly", serde_json::json!(-1.0)),
            ("unitsPerCustomerMonthly", serde_json::json!(0.0)),
            ("unitsPerCustomerMonthly", serde_json::json!(2e9)),
            ("upfrontCapex", serde_json::json!(-5.0)),
            ("label", serde_json::json!("x".repeat(81))),
        ];
        for (k, v) in cases {
            let e = unit_economics(&with(k, v.clone())).unwrap_err();
            assert_eq!(e.code(), "bad_input", "{k}={v}");
        }
        let mut i = ue(base());
        i.unit_price = f64::NAN;
        assert!(unit_economics(&i).is_err());
        i.unit_price = f64::INFINITY;
        assert!(unit_economics(&i).is_err());
        let mut i = ue(base());
        i.monthly_churn = f64::NAN;
        assert!(unit_economics(&i).is_err());
    }

    #[test]
    fn extreme_but_valid_inputs_never_yield_non_finite() {
        // Tiny churn with huge contribution overflows ltv: error, not inf.
        let mut v = base();
        v["unitPrice"] = 1e12.into();
        v["unitsPerCustomerMonthly"] = 1e9.into();
        v["monthlyChurn"] = 1e-300.into();
        assert!(unit_economics(&ue(v)).is_err());
        // Break-even beyond 2^53 customers is refused.
        let mut v = base();
        v["unitPrice"] = 1e-9.into();
        v["unitVariableCost"] = 0.0.into();
        v["fixedCostsMonthly"] = 1e12.into();
        assert!(unit_economics(&ue(v)).is_err());
        // Maximums that fit work.
        let mut v = base();
        v["unitPrice"] = 1e12.into();
        v["customers"] = 1_000_000_000u64.into();
        v["fixedCostsMonthly"] = 1e12.into();
        let o = unit_economics(&ue(v)).unwrap();
        assert!(o.monthly_profit_at_volume.is_finite());
    }

    /// Property: outputs are finite and break-even is the smallest volume with
    /// non-negative profit.
    #[test]
    fn property_break_even_is_minimal() {
        for price in [1.0, 9.99, 50.0, 1234.5] {
            for vc in [0.0, 0.5, 8.0] {
                for fixed in [0.0, 1.0, 999.0, 6000.0, 123_456.0] {
                    if vc >= price {
                        continue;
                    }
                    let mut v = base();
                    v["unitPrice"] = price.into();
                    v["unitVariableCost"] = vc.into();
                    v["fixedCostsMonthly"] = fixed.into();
                    let o = unit_economics(&ue(v)).unwrap();
                    let pc = o.contribution_per_customer_monthly;
                    let be = o.break_even_customers.unwrap();
                    assert!(be as f64 * pc >= fixed - 1e-6);
                    if be > 0 {
                        assert!((be - 1) as f64 * pc < fixed);
                    }
                    assert!(o.ltv.is_finite() && o.contribution_margin_pct.is_finite());
                }
            }
        }
    }
}
