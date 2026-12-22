import { isEnvelope, isKnownEvent, type RunEvent } from "@mye/contracts";
import { ReorderBuffer } from "./reorder.js";
import { SseParser } from "./sse.js";

/** Events with seq >= this come from the api (e.g. report.version.created): a separate lane, never reordered. */
export const API_SEQ_BASE = 1_000_000;

export interface SubscribeRunOptions {
  /** Resume after this seq (exclusive). Default: from the start. */
  afterSeq?: number;
  /** Known event types, delivered in seq order, duplicates dropped. */
  onEvent: (e: RunEvent) => void;
  /** Envelope-valid events of a type this build doesn't know. Default: ignored. */
  onUnknown?: (e: { type: string; seq: number }) => void;
  /** Called when a connection attempt fails or drops before the run ended. */
  onReconnect?: (info: { attempt: number; error?: unknown }) => void;
  /**
   * Called once when the stream is given up on: a fatal HTTP status (4xx except 408/429) or too many 429s.
   * subscribeRun then resolves without reconnecting. Without this callback the same stop happens silently.
   */
  onFatal?: (info: { status: number; error: Error }) => void;
  /** Consecutive 429 responses tolerated before giving up. Default 10 (each retried at the max delay). */
  maxRateLimitAttempts?: number;
  signal?: AbortSignal;
  maxBuffered?: number;
  /** Skip a gap at the head of the run lane after this long (ms). Default 2000. */
  gapTimeoutMs?: number;
  /** Reconnect delay bounds in ms. */
  retryMinMs?: number;
  retryMaxMs?: number;
  /** Override for tests; default global fetch. */
  fetch?: typeof fetch;
}

/**
 * Subscribe to `GET {baseUrl}/v1/runs/{runId}/events` (SSE over fetch: works in Node >= 22 and browsers).
 * Run lane (seq < API_SEQ_BASE) is reordered; gaps are skipped after `gapTimeoutMs` or at run.done/run.error.
 * API lane (seq >= API_SEQ_BASE) is delivered immediately, deduped by seq. Reconnects with `Last-Event-ID` set to
 * the highest delivered run-lane seq, until run.done / run.error has been delivered or `signal` aborts. Resolves when finished; never rejects on abort.
 */
/** Thrown internally for a non-2xx stream response. */
export class StreamStatusError extends Error {
  constructor(readonly status: number) {
    super(`events stream failed: ${status}`);
    this.name = "StreamStatusError";
  }
}

/** 4xx other than 408 (timeout) and 429 (rate limit) never succeed on retry. */
export const isFatalStatus = (status: number): boolean => status >= 400 && status < 500 && status !== 408 && status !== 429;

export async function subscribeRun(baseUrl: string, runId: string, opts: SubscribeRunOptions): Promise<void> {
  const doFetch = opts.fetch ?? fetch;
  const buf = new ReorderBuffer(opts.maxBuffered, (opts.afterSeq ?? -1) + 1);
  const minMs = opts.retryMinMs ?? 250;
  const maxMs = opts.retryMaxMs ?? 5000;
  const gapMs = opts.gapTimeoutMs ?? 2000;
  let finished = false;
  let attempt = 0;
  let rateLimited = 0;
  const maxRate = opts.maxRateLimitAttempts ?? 10;
  /** Highest delivered run-lane seq: the resume position. */
  let highest = opts.afterSeq ?? -1;
  const apiSeen = new Set<number>();
  let gapTimer: ReturnType<typeof setTimeout> | undefined;

  const deliver = (e: RunEvent) => {
    if (e.seq < API_SEQ_BASE && e.seq > highest) highest = e.seq;
    if (isKnownEvent(e)) opts.onEvent(e);
    else opts.onUnknown?.(e);
  };
  const clearGapTimer = () => {
    if (gapTimer) clearTimeout(gapTimer);
    gapTimer = undefined;
  };
  const armGapTimer = () => {
    if (buf.size === 0) return clearGapTimer();
    if (gapTimer) return;
    gapTimer = setTimeout(() => {
      gapTimer = undefined;
      buf.skipGap().forEach(deliver);
      armGapTimer();
    }, gapMs);
  };
  const isTerminal = (e: RunEvent) => e.type === "run.done" || e.type === "run.error";

  const handle = (e: RunEvent) => {
    if (e.seq >= API_SEQ_BASE) {
      if (apiSeen.has(e.seq)) return;
      apiSeen.add(e.seq);
      deliver(e);
      return;
    }
    if (finished) return;
    if (isTerminal(e)) {
      buf.push(e).forEach(deliver);
      buf.flush().forEach(deliver);
      finished = true;
      clearGapTimer();
      return;
    }
    buf.push(e).forEach(deliver);
    armGapTimer();
  };

  try {
    while (!finished && !opts.signal?.aborted) {
      let err: unknown;
      try {
        const headers: Record<string, string> = { accept: "text/event-stream" };
        if (highest >= 0) headers["last-event-id"] = String(highest);
        const res = await doFetch(`${baseUrl.replace(/\/$/, "")}/v1/runs/${encodeURIComponent(runId)}/events`, {
          headers,
          ...(opts.signal ? { signal: opts.signal } : {}),
        });
        if (!res.ok || !res.body) throw new StreamStatusError(res.status);
        attempt = 0;
        rateLimited = 0;
        const parser = new SseParser();
        const dec = new TextDecoder();
        const reader = res.body.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            // process the whole chunk even after the terminal event (api-lane events may follow it)
            for (const m of parser.feed(dec.decode(value, { stream: true }))) {
              let parsed: unknown;
              try {
                parsed = JSON.parse(m.data);
              } catch {
                continue;
              }
              if (!isEnvelope(parsed) || parsed.runId !== runId) continue;
              handle(parsed as RunEvent);
            }
            if (finished) return;
          }
        } finally {
          reader.cancel().catch(() => {});
        }
      } catch (e) {
        if (opts.signal?.aborted) return;
        err = e;
      }
      if (finished || opts.signal?.aborted) return;
      let delay: number | undefined;
      if (err instanceof StreamStatusError) {
        if (isFatalStatus(err.status) || (err.status === 429 && ++rateLimited > maxRate)) {
          opts.onFatal?.({ status: err.status, error: err });
          return;
        }
        if (err.status === 429) delay = maxMs;
      }
      attempt += 1;
      opts.onReconnect?.({ attempt, ...(err !== undefined ? { error: err } : {}) });
      await sleep(delay ?? Math.min(maxMs, minMs * 2 ** (attempt - 1)), opts.signal);
    }
  } finally {
    clearGapTimer();
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });
}
