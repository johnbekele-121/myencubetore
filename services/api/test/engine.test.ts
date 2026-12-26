import { describe, expect, it } from "vitest";
import type { Report } from "@mye/contracts";
import { EngineError, WasmEngineClient, defaultEngine } from "../src/engine.js";
import { patch, report1 } from "./fixtures.js";

describe("WasmEngineClient (real @mye/engine)", () => {
  const engine = new WasmEngineClient();
  it("is the default engine", () => expect(defaultEngine()).toBeInstanceOf(WasmEngineClient));
  it("assesses a legacy report with model 1: overall, verdict and counts", async () => {
    const a = await engine.assess(report1);
    expect(a.model).toBe(1);
    expect(a.overall).toBeGreaterThan(0);
    expect(["go", "conditional", "no-go", "incomplete"]).toContain(a.verdict);
    expect(a.total).toBe(report1.dimensions.length);
    expect(a.dealbreakers).toEqual([]);
  });
  it("assesses a model 2 report with weights from the lens", async () => {
    const r: Report = { ...report1, scoringModel: 2, dimensions: report1.dimensions.map((d) => ({ ...d, assessed: false })) };
    const a = await engine.assess(r);
    expect(a.model).toBe(2);
    expect(a.verdict).toBe("incomplete");
    expect(a.lens).toBe("bootstrapped");
  });
  it("adjustScore on a legacy report changes the overall and returns the assessment", async () => {
    const before = await engine.assess(report1);
    const res = await engine.applyPatch(report1, patch([{ op: "adjustScore", dimension: "regulatory", delta: 1, evidence: "terms signed" }]));
    expect(res.changed).toEqual(["regulatory"]);
    expect(res.overallBefore).toBe(before.overall);
    expect(res.overallAfter).toBeGreaterThan(res.overallBefore);
    expect(res.assessment.overall).toBe(res.overallAfter);
    expect(res.verdictBefore).toBe(before.verdict);
  });
  it("maps engine errors to this module's EngineError with the engine's code", async () => {
    const err = await engine.applyPatch(report1, patch([{ op: "setAssumption", assumptionId: "A9", status: "open" }])).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EngineError);
    expect((err as EngineError).code).toBe("unknown_target");
  });
});
