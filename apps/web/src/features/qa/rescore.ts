// Plain-words wording for the re-score of a dimension after a founder answer. Display only: the server decides every number.
import type { Rescore } from "@mye/contracts";
import { fmtScore } from "../../lib/verdict";

/** The server stops accepting retries after this many attempts. */
export const MAX_RESCORE_ATTEMPTS = 3;

/** "market-size" -> "Market size": the fallback when the report has no label for the key. */
export const humanizeKey = (key: string): string => {
  const words = key.replace(/[-_.]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : key;
};

type SkipReason = NonNullable<Rescore["skipReason"]>;
type FailReason = NonNullable<Rescore["failReason"]>;

// Typed by the contract's enums: a new value without a text fails typecheck.
const SKIPPED: Record<SkipReason, string> = {
  "legacy-report": "This report is from before the current scoring, so the score was not re-checked. Re-run due diligence to use re-scoring.",
  unassessed: "This dimension is not assessed yet, so there was no score to adjust. Re-run due diligence to get it scored.",
  "manual-score": "You set this score yourself, so it was left as it is.",
};

const NOT_CHECKED = "The score could not be re-checked";

const FAILED: Record<FailReason, string> = {
  busy: `${NOT_CHECKED}: another re-check of this dimension was already running.`,
  timeout: `${NOT_CHECKED}: it took too long and was stopped.`,
  provider: `${NOT_CHECKED}: the model provider failed.`,
  interrupted: `${NOT_CHECKED}: it was interrupted, for example by a restart.`,
  budget: `${NOT_CHECKED}: the daily token budget is used up.`,
  validation: `${NOT_CHECKED}: this score could no longer be changed by a re-check, for example because you set it yourself or the report changed.`,
  internal: `${NOT_CHECKED}: the re-check ended without a decision on the score.`,
  cancelled: `${NOT_CHECKED}: it was cancelled before it finished, for example because the app was shutting down.`,
  rejected: "The re-check proposed a change that the report rules rejected.",
  no_finding: `${NOT_CHECKED}: the answer added no finding to the report, so there was nothing new to weigh.`,
};

const RERUN = "Re-run due diligence to score the idea again.";
/** What the founder can do next: with a retry left, and without one. */
const NEXT_STEP: Partial<Record<FailReason, readonly [retry: string, noRetry: string]>> = {
  budget: ["Retry tomorrow, or raise the daily token budget in Settings.", "Raise the daily token budget in Settings."],
  validation: ["Retry to check it against the latest report.", RERUN],
  internal: ["Retry to run it again.", RERUN],
  cancelled: ["Retry to run it again.", RERUN],
};

/** An own entry of a text map; undefined for a value this build does not know. */
const textOf = <K extends string, V>(map: Partial<Record<K, V>>, key: string | undefined): V | undefined => (key !== undefined && Object.hasOwn(map, key) ? map[key as K] : undefined);

export const skippedText = (reason: string | undefined): string => textOf(SKIPPED, reason) ?? "The score was not re-checked.";

/**
 * `canRetry` adds the next step where there is one; leave it out where no Retry is shown (the desk rows).
 * `detail` says what the report rules rejected.
 */
export function failedText(reason: string | undefined, canRetry?: boolean, detail?: string): string {
  if (reason?.startsWith("rejected")) {
    const why = (detail ?? reason.replace(/^rejected:?\s*/, "")).trim();
    return why ? `${FAILED.rejected.slice(0, -1)}: ${why.replace(/[.!?]+$/, "")}.` : FAILED.rejected;
  }
  const text = textOf(FAILED, reason);
  if (!text) return `${NOT_CHECKED}.`;
  const next = canRetry === undefined ? undefined : textOf(NEXT_STEP, reason)?.[canRetry ? 0 : 1];
  return next ? `${text} ${next}` : text;
}

// `note` alone is a reply without the typed reason: it then holds the reason itself.
export const skipMessage = (r: Rescore): string => skippedText(r.skipReason ?? r.note);
export const failureMessage = (r: Rescore, canRetry?: boolean): string => (r.failReason ? failedText(r.failReason, canRetry, r.note) : failedText(r.note, canRetry));

/** False when a retry would weigh the same nothing again. */
export const canEverRetry = (r: Rescore): boolean => r.failReason !== "no_finding";

export const attemptsLeft = (r: Rescore): number => Math.max(0, MAX_RESCORE_ATTEMPTS - r.attempts);

/** The score moved text, e.g. "Market moved from 6 to 7". Falls back to "was updated" when the server gave no numbers. */
export function movedText(label: string, r: Rescore): string {
  if (r.scoreBefore === undefined || r.scoreAfter === undefined) return `${label} score was updated`;
  return `${label} moved from ${fmtScore(r.scoreBefore)} to ${fmtScore(r.scoreAfter)}`;
}

export function unchangedText(label: string, r: Rescore): string {
  // No run id: the answer added no finding, so the server never started a re-check.
  if (!r.runId) return `The answer added no new evidence, so the ${label} score was not re-checked`;
  const at = r.scoreAfter ?? r.scoreBefore;
  return `${label} stays${at !== undefined ? ` at ${fmtScore(at)}` : " the same"}: the answer added evidence but did not change the score`;
}

export const runningText = (label: string): string => `Re-checking the ${label} score…`;

/** Short result for a compact desk row. */
export function resultText(r: Rescore): string {
  switch (r.status) {
    case "running":
      return "Checking the score";
    case "done":
      return r.scoreBefore !== undefined && r.scoreAfter !== undefined ? `${fmtScore(r.scoreBefore)} → ${fmtScore(r.scoreAfter)}` : "Score updated";
    case "unchanged":
      return r.scoreAfter !== undefined ? `Stays at ${fmtScore(r.scoreAfter)}` : "Score unchanged";
    case "failed":
      return failureMessage(r);
    case "skipped":
      return skipMessage(r);
  }
}
