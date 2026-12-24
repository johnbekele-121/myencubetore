import { describe, expect, it } from "vitest";
import { EngineError, WasmEngineClient, defaultEngine } from "../src/engine.js";
import { patch, report1 } from "./fixtures.js";

describe("WasmEngineClient (real @mye/engine)", () => {
  const engine = new WasmEngineClient();
  it("is the default engine", () => expect(defaultEngine()).toBeInstanceOf(WasmEngineClient));
  it("computes overall and the gate", async () => {
    const o = await engine.overall(report1);
    expect(o.overall).toBeGreaterThan(0);
    expect(["go", "conditional", "no-go", "incomplete"]).toContain(o.verdict);
    expect(o.total).toBe(report1.dimensions.length);
  });
  it("adjustScore changes the overall", async () => {
    const before = await engine.overall(report1);
    const res = await engine.applyPatch(report1, patch([{ op: "adjustScore", dimension: "regulatory", delta: 1, evidence: "terms signed" }]));
    expect(res.changed).toEqual(["regulatory"]);
    expect(res.overallBefore).toBe(before.overall);
    expect(res.overallAfter).toBeGreaterThan(res.overallBefore);
  });
  it("maps engine errors to this module's EngineError", async () => {
    await expect(engine.applyPatch(report1, patch([{ op: "setAssumption", assumptionId: "A9", status: "open" }]))).rejects.toBeInstanceOf(EngineError);
  });
});
