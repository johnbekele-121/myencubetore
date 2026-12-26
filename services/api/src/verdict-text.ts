import type { Assessment, AssessmentReason, ConfidenceLevel, DimensionAssessment, EvidenceDelta, Lens, Report, RubricBand, Verdict } from "@mye/contracts";
import { rubrics } from "@mye/contracts/rubrics";

/**
 * Words for the engine's assessment, shared by the stage gate, the markdown export and the PDF.
 * Pure and deterministic: no number is computed here, only looked up, formatted or counted.
 */

export const VERDICT_LABEL: Record<Verdict, string> = {
  go: "Go",
  conditional: "Conditional",
  "no-go": "No-go",
  "needs-evidence": "Needs evidence",
  incomplete: "Incomplete",
};

export const CONFIDENCE_LABEL: Record<ConfidenceLevel, string> = { low: "Low", medium: "Medium", high: "High" };

export const LENS_LABEL: Record<Lens, string> = {
  bootstrapped: "Bootstrapped weights",
  angel: "Angel weights",
  vc: "Venture capital weights",
  grant: "Grant weights",
};

/** The assessment's dimension row for a key. */
export const dimensionOf = (a: Assessment, key: string): DimensionAssessment | undefined => a.dimensions.find((d) => d.key === key);

/** Rubric band for an assessed dimension: the band index comes from the engine, the text from the bundled rubric. */
export function bandOf(a: Assessment, key: string): { index: number; band: RubricBand } | undefined {
  const index = dimensionOf(a, key)?.band;
  const band = index === undefined ? undefined : rubrics[key]?.bands[index - 1];
  return index !== undefined && band ? { index, band } : undefined;
}

const labelOf = (report: Pick<Report, "dimensions">, key: string): string => report.dimensions.find((d) => d.key === key)?.label ?? key;

const times = (n: number, one: string, many: string): string => (n === 1 ? one : `${n} ${many}`);

/** One alternative that reaches the next level, e.g. "one more cited source and an accepted founder answer". */
export function deltaText(d: EvidenceDelta): string {
  const parts: string[] = [];
  if (d.citedSources) parts.push(times(d.citedSources, "one more cited source", "more cited sources"));
  if (d.graphFindings) parts.push(times(d.graphFindings, "one more profile finding", "more profile findings"));
  if (d.acceptedAnswers) parts.push(times(d.acceptedAnswers, "an accepted founder answer", "accepted founder answers"));
  return parts.join(" and ");
}

/** What a dimension needs to reach its next confidence level; undefined at high confidence. */
export function nextLevelText(d: DimensionAssessment): string | undefined {
  if (!d.nextLevel) return undefined;
  const alts = d.nextLevel.alternatives.map(deltaText).filter(Boolean);
  return alts.length ? `for ${d.nextLevel.level} confidence: ${alts.join(", or ")}` : undefined;
}

/** "Evidence needed" rows for a needs-evidence verdict: the dimensions in `missingEvidence`, in the engine's order. */
export function evidenceNeeded(a: Assessment, report: Pick<Report, "dimensions">): { key: string; label: string; need: string }[] {
  return a.missingEvidence.map((key) => {
    const d = dimensionOf(a, key);
    return { key, label: labelOf(report, key), need: (d && nextLevelText(d)) ?? "more evidence" };
  });
}

/** "Customer pull scored 3 with high confidence: blocks Go". */
export function dealbreakerTexts(a: Assessment, report: Pick<Report, "dimensions">): string[] {
  return a.dealbreakers.map((x) => `${labelOf(report, x.dimension)} scored ${fmt(x.score)} with ${x.confidence} confidence: blocks Go`);
}

/** Plain-language text for every engine reason code (a test iterates the contract's enum so a new code fails until it is worded here). */
export const reasonText = (r: AssessmentReason, a: Assessment, report: Pick<Report, "dimensions">): string => {
  const label = r.dimension ? labelOf(report, r.dimension) : "A dimension";
  const [overall, gate] = fmtPair(a.overall, a.gate);
  switch (r.code) {
    case "below-gate":
      return `overall ${overall} is below the gate ${gate}`;
    case "below-no-go-floor":
      return `overall ${overall} is far below the gate ${gate}`;
    case "core-low-confidence":
      return `${label} is a core dimension and its evidence is thin`;
    case "core-unassessed":
      return `${label} is a core dimension and is not assessed`;
    case "unconfirmed-low-score":
      return `${label} scored low on thin evidence: confirm or disprove it before moving on`;
    case "dealbreaker":
      return `${label} is a dealbreaker`;
    case "low-confidence":
      return "overall confidence is low";
    case "incomplete":
      return "too few dimensions are assessed";
  }
};

/** Conditions of a conditional or no-go verdict, from the engine's reasons (dealbreakers have their own text). */
export function conditionTexts(a: Assessment, report: Pick<Report, "dimensions">): string[] {
  return a.reasons.filter((r) => r.code !== "dealbreaker").map((r) => reasonText(r, a, report));
}

/** One decimal, like the rest of the UI. */
export const fmt = (n: number): string => (Number.isInteger(n) ? String(n) : n.toFixed(1));

/** Weight share as a whole-number percentage (display only; the share itself is the engine's). */
export const shareText = (share: number): string => `${(share * 100).toFixed(0)}%`;

/**
 * Overall and gate as text. One decimal, or integers as they are; when the two differ but round to the same text
 * ("6.5 is below 6.5"), both get as many decimals as it takes to tell them apart. `fixed`: always one decimal at least.
 */
export function fmtPair(overall: number, gate: number, fixed = 0): [string, string] {
  const one = (n: number) => (fixed === 1 || !Number.isInteger(n) ? n.toFixed(1) : String(n));
  const [a, b] = [one(overall), one(gate)];
  if (a !== b || overall === gate) return [a, b];
  for (let d = 2; d <= 6; d++) if (overall.toFixed(d) !== gate.toFixed(d)) return [overall.toFixed(d), gate.toFixed(d)];
  return [String(overall), String(gate)];
}
