// App-level watcher for active runs. A run finishing must refresh the idea's cached screens even when the
// Desk (which shows the run) is not mounted. Mounted once in the Shell via `useRunWatcher`.
import { useEffect } from "react";
import { subscribeRun } from "@mye/events";
import { api } from "../api/client";
import { pollRunStatus } from "./pollRunStatus";
import { onReportWritten, onRunTerminal, keys } from "./invalidate";
import { useQuery } from "./useQuery";

const MAX_WATCHED = 10;
const watched = new Map<string, AbortController>();
/** Runs already handled: a stale run list (still saying "running") must not make us re-track and re-invalidate in a loop. */
const finished = new Set<string>();
const MAX_FINISHED = 50;

/** Follow a run until it ends, then invalidate the idea's data. Idempotent per run id; bounded. */
export function trackRun(ideaId: string, runId: string): void {
  if (watched.has(runId) || finished.has(runId)) return;
  if (watched.size >= MAX_WATCHED) {
    const oldest = watched.keys().next().value;
    if (oldest !== undefined) untrackRun(oldest);
  }
  const ctl = new AbortController();
  watched.set(runId, ctl);
  const finish = (): void => {
    if (ctl.signal.aborted) return;
    untrackRun(runId);
    finished.add(runId);
    if (finished.size > MAX_FINISHED) finished.delete(finished.values().next().value as string);
    onRunTerminal(ideaId);
  };
  void subscribeRun("", runId, {
    signal: ctl.signal,
    onEvent: (e) => {
      if (e.type === "report.version.created") onReportWritten(ideaId);
      else if (e.type === "run.done" || e.type === "run.error") finish();
    },
    onFatal: () => {
      // stream unavailable for good: ask the status endpoint whether the run is over
      api.runs.status(runId, { signal: ctl.signal }).then(
        (st) => {
          if (st.state === "done" || st.state === "error") finish();
          else {
            // still queued or running but the stream is unavailable: poll with backoff, then finish
            void pollRunStatus(runId, ctl.signal).then((end) => {
              if (end) finish();
              else if (!ctl.signal.aborted) untrackRun(runId);
            });
          }
        },
        () => untrackRun(runId),
      );
    },
  }).catch(() => {
    /* aborted */
  });
}

export function untrackRun(runId: string): void {
  watched.get(runId)?.abort();
  watched.delete(runId);
}

export function stopAllRunWatchers(): void {
  for (const id of [...watched.keys()]) untrackRun(id);
  finished.clear();
}

/** Test helper. */
export const watchedRunCount = (): number => watched.size;

/**
 * Mount once in the Shell. Picks up runs that are already active for the current idea (page loaded mid-run),
 * and stops every watcher when the app unmounts.
 */
export function useRunWatcher(ideaId: string | undefined): void {
  const runs = useQuery(ideaId ? keys.runs(ideaId) : null, (signal) => api.runs.list(ideaId!, { signal }));
  useEffect(() => {
    if (!ideaId || !runs.data) return;
    for (const r of runs.data) if (r.state === "queued" || r.state === "running") trackRun(ideaId, r.runId);
  }, [ideaId, runs.data]);
  useEffect(() => stopAllRunWatchers, []);
}
