import { api, ApiError } from "../api/client";

export type RunStatus = Awaited<ReturnType<typeof api.runs.status>>;

/** Delays between status polls: 2 s, 4 s, 8 s, then 16 s and 30 s (capped). */
export const pollDelayMs = (attempt: number): number => Math.min(2000 * 2 ** attempt, 30_000);
/** Hard stop so a run that never ends cannot poll forever (about 2 hours at the cap). */
const MAX_POLLS = 240;

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done(): void {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

/**
 * Poll `api.runs.status` with backoff while a run is queued or running. Resolves with the terminal status
 * (`done` or `error`), or `null` when aborted, when the run is gone (404) or after the poll cap.
 * Transient failures (network, 5xx) are retried on the same schedule.
 */
export async function pollRunStatus(runId: string, signal: AbortSignal): Promise<RunStatus | null> {
  for (let attempt = 0; attempt < MAX_POLLS; attempt++) {
    await sleep(pollDelayMs(attempt), signal);
    if (signal.aborted) return null;
    try {
      const st = await api.runs.status(runId, { signal });
      if (signal.aborted) return null;
      if (st.state === "done" || st.state === "error") return st;
    } catch (e) {
      if (signal.aborted) return null;
      if (e instanceof ApiError && e.status === 404) return null;
    }
  }
  return null;
}
