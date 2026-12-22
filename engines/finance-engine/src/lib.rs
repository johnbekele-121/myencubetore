//! Founder cash flow and pilot funding paths.
//!
//! All money is integer PLN (`i64`). No floats touch money.

use serde::{Deserialize, Serialize};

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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Path {
    pub name: &'static str,
    pub cash_need_pln: i64,
    /// Months until the need is funded; `None` if it never is at the current surplus.
    pub months: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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
}
