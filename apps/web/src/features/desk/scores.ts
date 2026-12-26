// What a persona scored, for its row and panel on the Agent desk. Values come from the report and its assessment.
import type { Assessment, Report } from "@mye/contracts";
import { isAssessed, type ConfidenceLevel } from "../../lib/verdict";

export interface OwnedScore {
  key: string;
  label: string;
  score: number;
  /** Absent when the assessment is not available. */
  confidence?: ConfidenceLevel;
  rationale?: string;
  wouldChange?: string;
}

/** Assessed dimensions this persona owns, in report order. Empty when none has a score yet. */
export function ownedScores(report: Report | undefined, assessment: Assessment | undefined, personaId: string): OwnedScore[] {
  if (!report) return [];
  return report.dimensions
    .filter((d) => d.owner === personaId && isAssessed(d))
    .map((d) => {
      const da = assessment?.dimensions.find((x) => x.key === d.key);
      return {
        key: d.key,
        label: d.label,
        score: d.score,
        ...(da ? { confidence: da.confidence } : {}),
        ...(d.rationale ? { rationale: d.rationale } : {}),
        ...(d.wouldChange ? { wouldChange: d.wouldChange } : {}),
      };
    });
}
