import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import { schemas } from "../src/schemas.js";

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
for (const s of Object.values(schemas)) ajv.addSchema(s);

const check = (schema: { $id: string }, def: string, v: unknown) => {
  const fn = ajv.getSchema(`${schema.$id}#/$defs/${def}`);
  if (!fn) throw new Error(`no def ${def}`);
  return fn(v);
};

const input = {
  currency: "USD", unitPrice: 20, unitVariableCost: 4, customers: 500, cacPerCustomer: 60,
  monthlyChurn: 0.05, fixedCostsMonthly: 3000,
};
const output = {
  currency: "USD", contributionPerUnit: 16, contributionMarginPct: 80, contributionPerCustomerMonthly: 16,
  customerLifetimeMonths: 20, ltv: 320, ltvToCac: 5.33, cacPaybackMonths: 3.75, breakEvenCustomers: 188,
  monthlyProfitAtVolume: 5000, capexPaybackMonths: null, warnings: [],
};

describe("engine schema: unit economics", () => {
  it("accepts minimal and full input", () => {
    expect(check(schemas.engine, "UnitEconomicsInput", input)).toBe(true);
    const full = { ...input, unitsPerCustomerMonthly: 2.5, upfrontCapex: 10000, label: "base" };
    expect(check(schemas.engine, "UnitEconomicsInput", full)).toBe(true);
  });
  it.each([
    ["churn 0", { monthlyChurn: 0 }],
    ["churn above 1", { monthlyChurn: 1.5 }],
    ["negative variable cost", { unitVariableCost: -1 }],
    ["zero price", { unitPrice: 0 }],
    ["bad currency", { currency: "usd" }],
    ["fractional customers", { customers: 1.5 }],
    ["negative cac", { cacPerCustomer: -5 }],
    ["zero units per customer", { unitsPerCustomerMonthly: 0 }],
    ["long label", { label: "x".repeat(81) }],
    ["extra property", { surprise: true }],
  ])("rejects input with %s", (_n, patch) => {
    expect(check(schemas.engine, "UnitEconomicsInput", { ...input, ...patch })).toBe(false);
  });
  it("rejects input missing a required field", () => {
    const { monthlyChurn: _m, ...rest } = input;
    expect(check(schemas.engine, "UnitEconomicsInput", rest)).toBe(false);
  });
  it("accepts output with nulls and warnings", () => {
    expect(check(schemas.engine, "UnitEconomicsOutput", output)).toBe(true);
    const o = { ...output, label: "stress", ltvToCac: null, cacPaybackMonths: null, breakEvenCustomers: null,
      warnings: ["negative_contribution", "below_break_even"] };
    expect(check(schemas.engine, "UnitEconomicsOutput", o)).toBe(true);
  });
  it("rejects output with unknown warning or fractional break-even", () => {
    expect(check(schemas.engine, "UnitEconomicsOutput", { ...output, warnings: ["bad"] })).toBe(false);
    expect(check(schemas.engine, "UnitEconomicsOutput", { ...output, breakEvenCustomers: 1.5 })).toBe(false);
  });
  it("lists the op", () => {
    const fn = ajv.getSchema(schemas.engine.$id)!;
    expect(fn({ op: "finance.unitEconomics", input })).toBe(true);
  });
});

describe("engine schema: overall", () => {
  const o = { overall: 6.2, verdict: "conditional", assessed: 7, total: 9 };
  it("accepts every verdict including incomplete", () => {
    for (const v of ["go", "conditional", "no-go", "incomplete"])
      expect(check(schemas.engine, "OverallOutput", { ...o, verdict: v })).toBe(true);
  });
  it("rejects unknown verdict, negative counts and extras", () => {
    expect(check(schemas.engine, "OverallOutput", { ...o, verdict: "maybe" })).toBe(false);
    expect(check(schemas.engine, "OverallOutput", { ...o, assessed: -1 })).toBe(false);
    expect(check(schemas.engine, "OverallOutput", { ...o, extra: 1 })).toBe(false);
  });
});

describe("report schema: Dimension.assessed", () => {
  const dim = { key: "market", label: "Market", weight: 1, score: 5, owner: "intel" };
  it("is optional boolean", () => {
    expect(check(schemas.report, "Dimension", dim)).toBe(true);
    expect(check(schemas.report, "Dimension", { ...dim, assessed: false })).toBe(true);
    expect(check(schemas.report, "Dimension", { ...dim, assessed: "yes" })).toBe(false);
  });
});
