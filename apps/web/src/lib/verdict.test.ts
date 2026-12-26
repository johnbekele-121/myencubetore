import { describe, expect, it } from "vitest";
import type { DimensionAssessment, Verdict } from "@mye/contracts";
import { CONFIDENCE_LABEL, deltaText, fmtScore, lensText, nextLevelText, passesGate, VERDICT_LABEL, VERDICT_MEANING, VERDICT_TONE } from "./verdict";

const VERDICTS: Verdict[] = ["go", "conditional", "no-go", "needs-evidence", "incomplete"];

describe("verdict vocabulary", () => {
  it("labels all five verdicts in words", () => {
    expect(VERDICTS.map((v) => VERDICT_LABEL[v])).toEqual(["Go", "Conditional", "No-go", "Needs evidence", "Incomplete"]);
  });

  it("only Go is good and only No-go is critical; every verdict has a meaning sentence", () => {
    expect(VERDICTS.filter((v) => VERDICT_TONE[v] === "good")).toEqual(["go"]);
    expect(VERDICTS.filter((v) => VERDICT_TONE[v] === "crit")).toEqual(["no-go"]);
    for (const v of VERDICTS) expect(VERDICT_MEANING[v].length).toBeGreaterThan(10);
  });

  it("only a Go passes the gate", () => {
    expect(VERDICTS.filter((v) => passesGate(v))).toEqual(["go"]);
    expect(passesGate(undefined)).toBe(false);
  });

  it("words the lens and the confidence levels", () => {
    expect(lensText("bootstrapped")).toBe("Weighted for a bootstrapped business");
    expect(lensText("grant")).toBe("Weighted for grant funding");
    expect(CONFIDENCE_LABEL.medium).toBe("Medium");
  });

  it("formats scores: whole numbers bare, decimals with one place", () => {
    expect(fmtScore(3)).toBe("3");
    expect(fmtScore(6.54)).toBe("6.5");
  });
});

describe("what raises confidence, in plain words", () => {
  it("words each kind of evidence", () => {
    expect(deltaText({ citedSources: 1 })).toBe("one more cited source");
    expect(deltaText({ citedSources: 2 })).toBe("two more cited sources");
    expect(deltaText({ citedSources: 7 })).toBe("7 more cited sources");
    expect(deltaText({ acceptedAnswers: 1 })).toBe("an accepted answer from you");
    expect(deltaText({ graphFindings: 2 })).toBe("two more findings from your profile");
    expect(deltaText({ citedSources: 1, acceptedAnswers: 1 })).toBe("one more cited source and an accepted answer from you");
  });

  it("joins the alternatives with 'or' and is empty at the top level", () => {
    const base = { key: "market", assessed: true, score: 7, weightPoints: 1, weightShare: 0.1, core: false, confidence: "low", evidence: { citedSources: 0, graphFindings: 0, estimates: 0, acceptedAnswers: 0 } } as const;
    const d: DimensionAssessment = { ...base, nextLevel: { level: "medium", alternatives: [{ citedSources: 1 }, { acceptedAnswers: 1 }] } };
    expect(nextLevelText(d)).toBe("one more cited source, or an accepted answer from you");
    expect(nextLevelText({ ...base, confidence: "high" })).toBeUndefined();
  });
});
