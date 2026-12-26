import { describe, expect, it } from "vitest";
import { assessmentOf, SCENARIOS } from "./scoring";

// Guards the fixtures: each named scenario really produces the verdict it stands for.
describe("scoring fixtures", () => {
  it.each([
    ["go", "go"],
    ["conditional", "conditional"],
    ["dealbreaker", "no-go"],
    ["belowFloor", "no-go"],
    ["needsEvidence", "needs-evidence"],
    ["incomplete", "incomplete"],
    ["legacy", undefined],
  ] as const)("%s", (name, verdict) => {
    const a = assessmentOf(SCENARIOS[name]());
    if (verdict) expect(a.verdict).toBe(verdict);
    if (name === "dealbreaker") expect(a.dealbreakers.map((d) => d.dimension)).toEqual(["customer"]);
    if (name === "belowFloor") expect(a.dealbreakers).toEqual([]);
    if (name === "needsEvidence") expect(a.missingEvidence.length).toBeGreaterThan(0);
    if (name === "legacy") expect(a.model).toBe(1);
    else expect(a.model).toBe(2);
  });
});
