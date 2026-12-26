// Plain-language sentences for the decision block. Every number comes from the assessment; this only words it.
import type { Assessment, AssessmentReason } from "@mye/contracts";
import { CONFIDENCE_LABEL, coverageText, fmtScore, lensText, provisionalText, VERDICT_LABEL } from "../../lib/verdict";
import { fmt } from "./parts";

export type LabelOf = (dimensionKey: string) => string;

export const isModel2 = (a: Assessment): boolean => a.model === 2;

export function dealbreakerText(d: Assessment["dealbreakers"][number], label: LabelOf): string {
  return `${label(d.dimension)} scored ${fmtScore(d.score)} with ${d.confidence} confidence: this blocks a Go.`;
}

/** One sentence per reason, or undefined for reasons shown elsewhere (dealbreakers) or codes this client does not know. */
export function reasonText(r: AssessmentReason, a: Assessment, label: LabelOf): string | undefined {
  const dim = r.dimension ? label(r.dimension) : "A dimension";
  switch (r.code) {
    case "incomplete":
      return `Only ${a.assessed} of ${a.total} dimensions have a score.`;
    case "low-confidence":
      return "Overall confidence is low: most of the weight rests on thin evidence.";
    case "below-no-go-floor":
      return `Overall ${fmt(a.overall)} is well below the gate of ${fmt(a.gate)}.`;
    case "below-gate":
      return `Overall ${fmt(a.overall)} is below the gate of ${fmt(a.gate)}.`;
    case "core-low-confidence":
      return `${dim} is a core dimension and its evidence is thin.`;
    case "core-unassessed":
      return `${dim} is a core dimension and has not been assessed yet.`;
    case "unconfirmed-low-score": {
      const d = r.dimension ? a.dimensions.find((x) => x.key === r.dimension) : undefined;
      return `${dim} scored low${d ? ` (${fmtScore(d.score)})` : ""}, but the evidence is too thin to count it as a blocker yet.`;
    }
    default:
      return undefined;
  }
}

/** The one sentence a screen reader gets for the whole decision block. */
export function decisionSummary(a: Assessment): string {
  if (a.verdict === "incomplete") return `${VERDICT_LABEL.incomplete}. ${coverageText(a.assessed, a.total)}. ${provisionalText(fmt(a.overall), a.assessed, false)}.`;
  const parts = [
    `${VERDICT_LABEL[a.verdict]}.`,
    `Overall ${fmt(a.overall)} out of 10, ${CONFIDENCE_LABEL[a.confidence].toLowerCase()} confidence.`,
    a.model === 2 ? `${lensText(a.lens)}.` : "",
    a.dealbreakers.length ? `${a.dealbreakers.length} ${a.dealbreakers.length === 1 ? "dealbreaker" : "dealbreakers"}.` : "",
    a.missingEvidence.length ? `Evidence needed for ${a.missingEvidence.length} ${a.missingEvidence.length === 1 ? "dimension" : "dimensions"}.` : "",
  ];
  return parts.filter(Boolean).join(" ");
}
