// Labels and status styles for the engine verdict. Display only: the engine decides the verdict.
import type { Tone } from "@mye/ui";

/** Mirrors `Verdict` in engine.schema.json (not yet re-exported by @mye/contracts' index). */
export type Verdict = "go" | "conditional" | "no-go" | "incomplete";
/** Mirrors `OverallOutput` in engine.schema.json. */
export interface OverallOutput {
  overall: number;
  verdict: Verdict;
  assessed: number;
  total: number;
}

export const VERDICT_LABEL: Record<Verdict, string> = {
  go: "Passes the gate",
  conditional: "Below the gate",
  "no-go": "Below the gate",
  incomplete: "Incomplete",
};

export const VERDICT_TONE: Record<Verdict, Tone> = { go: "good", conditional: "crit", "no-go": "crit", incomplete: "warn" };

export const INCOMPLETE_NOTE = "Too few dimensions were assessed for a verdict. Re-run due diligence.";

/** True only for a verdict that clears the gate; "incomplete" never does. */
export const passesGate = (v: Verdict | undefined): boolean => v === "go";

/** An absent flag means a legacy report: assessed. */
export const isAssessed = (d: { assessed?: boolean | undefined }): boolean => d.assessed !== false;

/** "Based on A of T dimensions" when some are unassessed, otherwise undefined. */
export const basedOn = (assessed: number | undefined, total: number | undefined): string | undefined =>
  assessed !== undefined && total !== undefined && assessed < total ? `Based on ${assessed} of ${total} dimensions` : undefined;
