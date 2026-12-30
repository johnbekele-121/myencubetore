// Follows a running re-score: its run events refresh the question, report, versions and assessment, and a slow
// re-read of the question backs it up when the stream drops or the question settles a moment after the run.
import { useEffect } from "react";
import { subscribeRun } from "@mye/events";
import type { Rescore } from "@mye/contracts";
import { invalidate } from "./useQuery";
import { keys, onReportWritten, onRunTerminal } from "./invalidate";

export const RESCORE_POLL_MS = 4000;

export function useRescoreFollow(ideaId: string, rescore: Rescore | undefined): void {
  const running = rescore?.status === "running";
  const runId = running ? rescore?.runId : undefined;
  useEffect(() => {
    if (!running) return;
    const ctl = new AbortController();
    // safety net: re-read the question while it says running (stream dropped, or the question settles after the run ends)
    const timer = setInterval(() => invalidate(keys.questions(ideaId)), RESCORE_POLL_MS);
    if (runId) {
      void subscribeRun("", runId, {
        signal: ctl.signal,
        onEvent: (e) => {
          if (e.type === "report.version.created") {
            onReportWritten(ideaId);
            invalidate(keys.questions(ideaId));
          } else if (e.type === "run.done" || e.type === "run.error") onRunTerminal(ideaId);
        },
        onFatal: () => invalidate(keys.questions(ideaId)),
      }).catch(() => {
        /* aborted */
      });
    }
    return () => {
      ctl.abort();
      clearInterval(timer);
    };
  }, [ideaId, running, runId]);
}
