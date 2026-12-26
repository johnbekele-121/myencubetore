import { describe, expect, it } from "vitest";
import type { Report, ReportPatch } from "@mye/contracts";
import { EngineError, applyPatch, assess, call, overall, unitEconomics } from "../src/index.js";

const report: Report = {
  ideaId: "shiftplate",
  version: 1,
  scenario: { market: "US", funding: "bootstrapped" },
  thesis: "Hospital canteens sell end-of-shift surplus to night staff.",
  dimensions: [
    { key: "competition", label: "Competition", weight: 1.25, score: 6.5, owner: "intel" },
    { key: "regulatory", label: "Regulatory risk", weight: 1, score: 5.5, owner: "compliance" },
  ],
  findings: [],
  assumptions: [],
  sources: [],
  gate: 6.5,
  createdAt: "2026-12-22T00:00:00.000Z",
};

const patch: ReportPatch = {
  ideaId: "shiftplate",
  baseVersion: 1,
  author: { kind: "persona", id: "compliance", runId: "run-1" },
  reason: "test",
  ops: [{ op: "adjustScore", dimension: "regulatory", delta: 1.5, evidence: "safe harbour confirmed" }],
};

describe("@mye/engine", () => {
  it("sensitivity.filter round trips", () => {
    const out = call<{ kept: unknown[] }>("sensitivity.filter", { text: "I build APIs. I feel stressed." });
    expect(out.kept).toHaveLength(1);
  });

  it("score.overall is the weighted mean", () => {
    const r = overall(report);
    expect(r.overall).toBeCloseTo((6.5 * 1.25 + 5.5) / 2.25, 6);
    expect(r.passesGate).toBe(false);
    expect(r.verdict).toBe("conditional");
    expect([r.assessed, r.total]).toEqual([2, 2]);
  });

  it("score.overall counts only assessed dimensions and reports incomplete", () => {
    const dims = ["a", "b", "c", "d"].map((key, i) => ({
      key,
      label: key,
      weight: 1,
      score: 8 - i,
      owner: "cfo" as const,
      assessed: i < 2,
    }));
    const r = overall({ dimensions: dims, gate: 6.5 });
    expect(r.overall).toBeCloseTo(7.5, 9);
    expect(r.verdict).toBe("incomplete");
    expect(r.passesGate).toBe(false);
    expect([r.assessed, r.total]).toEqual([2, 4]);
  });

  it("unitEconomics returns the golden numbers", () => {
    const o = unitEconomics({
      currency: "USD",
      unitPrice: 50,
      unitVariableCost: 10,
      customers: 300,
      cacPerCustomer: 100,
      monthlyChurn: 0.05,
      fixedCostsMonthly: 6000,
    });
    expect(o.ltv).toBeCloseTo(800, 9);
    expect(o.ltvToCac).toBeCloseTo(8, 9);
    expect(o.breakEvenCustomers).toBe(150);
    expect(o.capexPaybackMonths).toBeNull();
    expect(o.warnings).toEqual([]);
  });

  it("unitEconomics rejects bad input with bad_input", () => {
    expect(() =>
      unitEconomics({
        currency: "USD",
        unitPrice: 0,
        unitVariableCost: 1,
        customers: 1,
        cacPerCustomer: 1,
        monthlyChurn: 0.1,
        fixedCostsMonthly: 1,
      }),
    ).toThrowError(expect.objectContaining({ code: "bad_input" }));
  });

  it("applyPatch adjustScore changes the overall", () => {
    const r = applyPatch(report, patch);
    expect(r.overallAfter).toBeGreaterThan(r.overallBefore);
    expect(r.changed).toEqual(["regulatory"]);
    expect(overall(r.report).overall).toBeCloseTo(r.overallAfter, 6);
  });

  it("unknown op throws EngineError with a code", () => {
    try {
      call("nope", {});
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(EngineError);
      expect((e as EngineError).code).toBe("bad_call");
    }
  });

  it("bad input throws bad_input", () => {
    expect(() => call("score.overall", {})).toThrowError(expect.objectContaining({ code: "bad_input" }));
  });

  it("score.assess returns the golden case C assessment", () => {
    // ADR-0002 case C: well-evidenced weak idea, bootstrapped lens, customer scored 3.
    const keys = ["market", "problem", "customer", "competition", "regulatory", "feasibility", "gtm", "economics", "founder"];
    const scores = [8, 9, 3, 8, 8, 9, 8, 9, 8];
    const golden: Report = {
      ideaId: "golden",
      version: 1,
      scoringModel: 2,
      scenario: { market: "US", funding: "bootstrapped" },
      thesis: "A thesis that is long enough.",
      dimensions: keys.map((key, i) => ({ key, label: key, weight: 1, score: scores[i] ?? 0, owner: "cfo" as const })),
      findings: keys.flatMap((k) =>
        [1, 2, 3].map((n) => ({
          id: `f-${k}-${n}`,
          persona: "intel" as const,
          text: "t",
          dimension: k,
          grounding: { kind: "cited" as const, sourceIds: [n] },
        })),
      ),
      assumptions: [],
      sources: [1, 2, 3].map((id) => ({ id, title: "s", publisher: "p", kind: "docs" as const, url: "https://x.dev" })),
      gate: 6.5,
      createdAt: "2026-12-26T00:00:00.000Z",
    };
    const a = assess(golden);
    expect(a.overall).toBeCloseTo(137 / 18, 9);
    expect(a.verdict).toBe("no-go");
    expect(a.confidence).toBe("high");
    expect(a.model).toBe(2);
    expect(a.dealbreakers).toEqual([{ dimension: "customer", score: 3, confidence: "high" }]);
    expect(a.reasons).toEqual([{ code: "dealbreaker", dimension: "customer" }]);
    // A report without scoringModel is scored by the legacy model.
    const { scoringModel: _drop, ...legacy } = golden;
    expect(assess(legacy as Report).model).toBe(1);
  });

  it("score.applyPatch returns the assessment and enforces the persona rules", () => {
    const withIds: ReportPatch = {
      ...patch,
      ops: [{ op: "adjustScore", dimension: "regulatory", delta: 1, evidence: "x" }],
    };
    const legacy = applyPatch(report, withIds);
    expect(legacy.assessment.model).toBe(1);
    expect(legacy.assessment.overall).toBeCloseTo(legacy.overallAfter, 9);
    const v2: Report = { ...report, scoringModel: 2 };
    expect(() => applyPatch(v2, withIds)).toThrowError(EngineError);
    try {
      applyPatch(v2, withIds);
    } catch (e) {
      expect((e as EngineError).code).toBe("invalid");
    }
  });
});
