import { describe, expect, it } from "vitest";
import type { Report, ReportPatch } from "@mye/contracts";
import { EngineError, applyPatch, call, overall } from "../src/index.js";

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
});
