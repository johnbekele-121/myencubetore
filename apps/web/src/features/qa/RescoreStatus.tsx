import { useRef, useState } from "react";
import { Link } from "react-router-dom";
import type { Question, RescoreRefusalCode } from "@mye/contracts";
import { Button, StatusDot } from "@mye/ui";
import { ApiError, api, type Rescore, type StoredVersion } from "../../api/client";
import { useAnchor } from "../../anchors";
import { keys } from "../../state/invalidate";
import { trackRun } from "../../state/runWatcher";
import { useRescoreFollow } from "../../state/useRescoreFollow";
import { invalidate, setQueryData, useQuery } from "../../state/useQuery";
import { slug } from "../report/parts";
import { MAX_RESCORE_ATTEMPTS, attemptsLeft, canEverRetry, failureMessage, humanizeKey, movedText, runningText, skipMessage, unchangedText } from "./rescore";

/** Label of a dimension from the latest report, else the key in words. */
export function useDimensionLabel(ideaId: string, key: string | undefined, enabled = true): { label: string; slug: string } {
  const latest = useQuery<StoredVersion>(enabled && key ? `report:${ideaId}:latest` : null, (signal) => api.reports.version(ideaId, "latest", { signal }));
  const label = latest.data?.report.dimensions.find((d) => d.key === key)?.label ?? humanizeKey(key ?? "");
  return { label, slug: slug(label) };
}

/** The 409 `code`s of the retry route; an unknown code gets the general 409 text. */
const REFUSED: Record<RescoreRefusalCode, string> = {
  answering: "This question is being answered again right now. Wait for that answer to be evaluated before you retry.",
  running: "A re-check of this answer is already running. Wait for it to finish.",
  attempts: "All the retries for this answer are used up.",
  not_failed: "There is no failed re-check to retry for this answer. Reload to see the current state.",
  not_accepted: "Only an accepted or partial answer can be re-checked.",
  no_dimension: "This question is not tied to a dimension in the latest report, so there is no score to re-check.",
  unassessed: "This dimension is not assessed yet, so there is no score to adjust. Re-run due diligence to get it scored.",
  no_finding: "The latest report has no evidence from this answer, so there is nothing new to weigh.",
};

export function retryErrorText(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 422) return "This report is from before the current scoring, so the score cannot be re-checked. Re-run due diligence first.";
    const code = (e.body as { code?: unknown } | undefined)?.code;
    if (e.status === 409 && typeof code === "string" && Object.hasOwn(REFUSED, code)) return REFUSED[code as RescoreRefusalCode];
    if (e.status === 409) return "A re-check cannot start now: one is already running, the retries are used up, or the answer was not accepted. Reload to see the current state.";
    return `The retry could not start: ${e.error}.`;
  }
  return "The retry could not start. Check your connection and try again.";
}

/**
 * Take the rescore of an answer or retry response: replace it in the cached question list, so the status line updates
 * before the re-read, and hand a running run to the app-level watcher, which follows it after this screen is left.
 */
export function patchQuestionRescore(ideaId: string, questionId: string, rescore: Rescore): void {
  setQueryData<{ ideaId: string; questions: Question[] }>(keys.questions(ideaId), (prev) => (prev ? { ...prev, questions: prev.questions.map((q) => (q.id === questionId ? { ...q, rescore } : q)) } : (prev as never)));
  if (rescore.status === "running" && rescore.runId) trackRun(ideaId, rescore.runId);
}

function RetryButton({ ideaId, question }: { ideaId: string; question: Question }) {
  const anchor = useAnchor("btn", "retry-rescore", question.id.replace(/[^A-Za-z0-9_.-]/g, "_"));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  async function retry() {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setError(null);
    try {
      const res = await api.qa.rescore(ideaId, question.id);
      patchQuestionRescore(ideaId, question.id, res.rescore);
      invalidate(keys.questions(ideaId));
    } catch (e) {
      setError(retryErrorText(e));
      if (e instanceof ApiError && e.status === 409) invalidate(keys.questions(ideaId));
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }
  return (
    <>
      <Button type="button" size="sm" loading={pending} disabled={pending} onClick={() => void retry()} {...anchor}>
        Retry
      </Button>
      {error ? (
        <p className="qa-err" role="alert">
          {error}
        </p>
      ) : null}
    </>
  );
}

/**
 * One status line for the re-score of the question's dimension. Without `rescore` it shows nothing, but the live region
 * stays mounted (empty and unnamed), so the first status text is announced. Retry and its error sit outside the region.
 */
export function RescoreStatus({ ideaId, question }: { ideaId: string; question: Question }) {
  const r = question.rescore;
  useRescoreFollow(ideaId, r);
  const { label, slug: dimSlug } = useDimensionLabel(ideaId, r?.dimensionKey, r !== undefined);
  const base = `/ideas/${encodeURIComponent(ideaId)}`;
  let tone: "good" | "warn" | "crit" | "neutral" | "accent" = "neutral";
  let body: React.ReactNode;
  switch (r?.status) {
    case "running":
      tone = "accent";
      body = runningText(label);
      break;
    case "done":
      tone = "good";
      body = (
        <>
          {movedText(label, r)}.{" "}
          <Link to={`${base}/report?tab=${encodeURIComponent(dimSlug)}`}>Show {label} in the report</Link>
          {r.fromVersion !== undefined && r.toVersion !== undefined ? (
            <>
              {" · "}
              <Link to={`${base}/versions?from=${r.fromVersion}&to=${r.toVersion}`}>See what changed in v{r.toVersion}</Link>
            </>
          ) : null}
        </>
      );
      break;
    case "unchanged":
      body = `${unchangedText(label, r)}.`;
      break;
    case "failed":
      tone = "warn";
      body = (
        <>
          {failureMessage(r, attemptsLeft(r) > 0)}{" "}
          {!canEverRetry(r) ? null : attemptsLeft(r) === 0 ? `All ${MAX_RESCORE_ATTEMPTS} attempts are used, so there is no retry.` : r.attempts > 0 ? `Attempt ${r.attempts} of ${MAX_RESCORE_ATTEMPTS}.` : null}
        </>
      );
      break;
    case "skipped":
      body = skipMessage(r);
      break;
  }
  return (
    <div className={r ? "qa-rescore" : "qa-rescore-idle"} data-status={r?.status}>
      <div className="qa-rescore-live" role="status" aria-live="polite" aria-label={r ? "Score re-check" : undefined} data-status={r?.status}>
        {r ? (
          <StatusDot tone={tone} pulse={r.status === "running"}>
            <span className="qa-rescore-text">{body}</span>
          </StatusDot>
        ) : null}
      </div>
      {r?.status === "failed" && canEverRetry(r) && attemptsLeft(r) > 0 ? <RetryButton ideaId={ideaId} question={question} /> : null}
    </div>
  );
}
