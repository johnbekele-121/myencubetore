// Labels, tones and plain-language wording for the engine verdict and assessment. Display only: the engine decides.
import type { Tone } from "@mye/ui";

import type { Assessment, ConfidenceLevel, DimensionAssessment, EvidenceDelta, OverallOutput, Verdict } from "@mye/contracts";

export type { Assessment, ConfidenceLevel, DimensionAssessment, OverallOutput, Verdict };

/** The label always carries the meaning; colour only backs it up. */
export const VERDICT_LABEL: Record<Verdict, string> = {
  go: "Go",
  conditional: "Conditional",
  "no-go": "No-go",
  "needs-evidence": "Needs evidence",
  incomplete: "Incomplete",
};

/** Go is good and No-go is critical; every other verdict is a warning, never green or red. */
export const VERDICT_TONE: Record<Verdict, Tone> = { go: "good", conditional: "warn", "no-go": "crit", "needs-evidence": "warn", incomplete: "warn" };

export const INCOMPLETE_NOTE = "Too few dimensions were assessed for a verdict. Re-run due diligence.";

/** One short sentence on what each verdict means for the founder. */
export const VERDICT_MEANING: Record<Verdict, string> = {
  go: "Strong enough to move on to the prototype.",
  conditional: "Promising, but the conditions below need to be met first.",
  "no-go": "Not recommended as it stands.",
  "needs-evidence": "No go or no-go yet: the evidence behind the scores is too thin to decide.",
  incomplete: INCOMPLETE_NOTE,
};

/** True only for a verdict that clears the gate; every other verdict never does. */
export const passesGate = (v: Verdict | undefined): boolean => v === "go";

/** An absent flag means a legacy report: assessed. */
export const isAssessed = (d: { assessed?: boolean | undefined }): boolean => d.assessed !== false;

/** "Based on A of T dimensions" when some are unassessed, otherwise undefined. */
export const basedOn = (assessed: number | undefined, total: number | undefined): string | undefined =>
  assessed !== undefined && total !== undefined && assessed < total ? `Based on ${assessed} of ${total} dimensions` : undefined;

export const CONFIDENCE_LABEL: Record<ConfidenceLevel, string> = { low: "Low", medium: "Medium", high: "High" };
export const CONFIDENCE_TONE: Record<ConfidenceLevel, Tone> = { low: "warn", medium: "neutral", high: "good" };
/** Shown once per screen, next to the first confidence figure. */
export const CONFIDENCE_HELP = "Confidence is how much evidence backs a score.";

const LENS_WORDS: Record<Assessment["lens"], string> = {
  bootstrapped: "a bootstrapped business",
  angel: "angel funding",
  vc: "venture capital",
  grant: "grant funding",
};
export const lensText = (lens: Assessment["lens"]): string => `Weighted for ${LENS_WORDS[lens]}`;

const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five"];
const count = (n: number): string => NUMBER_WORDS[n] ?? String(n);

/** "one more cited source and an accepted answer from you" for one alternative. */
export function deltaText(d: EvidenceDelta): string {
  const parts: string[] = [];
  if (d.citedSources) parts.push(d.citedSources === 1 ? "one more cited source" : `${count(d.citedSources)} more cited sources`);
  if (d.graphFindings) parts.push(d.graphFindings === 1 ? "one more finding from your profile" : `${count(d.graphFindings)} more findings from your profile`);
  if (d.acceptedAnswers) parts.push(d.acceptedAnswers === 1 ? "an accepted answer from you" : `${count(d.acceptedAnswers)} accepted answers from you`);
  return parts.join(" and ");
}

/** What would raise a dimension's confidence, e.g. "one more cited source, or an accepted answer from you". */
export function nextLevelText(d: DimensionAssessment): string | undefined {
  if (!d.nextLevel) return undefined;
  const alts = d.nextLevel.alternatives.map(deltaText).filter(Boolean);
  return alts.length ? alts.join(", or ") : undefined;
}

/** Score as shown in prose and bars: whole scores bare ("3"), manual decimals with one place ("6.5"). */
export const fmtScore = (n: number): string => (Number.isInteger(n) ? String(n) : n.toFixed(1));

/** "1 of 9 dimensions assessed": the headline of an Incomplete report, where no overall can be trusted. */
export const coverageText = (assessed: number, total: number): string => `${assessed} of ${total} dimension${total === 1 ? "" : "s"} assessed`;

/** The overall of an Incomplete report, as small provisional text. `overall` is already formatted. */
export const provisionalText = (overall: string, assessed: number, withConfidence = true): string =>
  `Provisional score ${overall} from ${assessed} dimension${assessed === 1 ? "" : "s"}${withConfidence ? " · confidence not meaningful yet" : ""}`;
