import { isEnvelope, isKnownEvent, type RunEvent } from "@mye/contracts";
import { ReorderBuffer } from "./reorder.js";
import { SseParser } from "./sse.js";

export interface SubscribeRunOptions {
  /** Resume after this seq (exclusive). Default: from the start. */
  afterSeq?: number;
  /** Known event types, delivered in seq order, duplicates dropped. */
  onEvent: (e: RunEvent) => void;
  /** Envelope-valid events of a type this build doesn't know. Default: ignored. */
  onUnknown?: (e: { type: string; seq: number }) => void;
  /** Called when a connection attempt fails or drops before the run ended. */
  onReconnect?: (info: { attempt: number; error?: unknown }) => void;
  signal?: AbortSignal;
  maxBuffered?: number;
  /** Reconnect delay bounds in ms. */
  retryMinMs?: number;
  retryMaxMs?: number;
  /** Override for tests; default global fetch. */
  fetch?: typeof fetch;
}

/**
 * Subscribe to `GET {baseUrl}/v1/runs/{runId}/events` (SSE over fetch: works in Node >= 22 and browsers).
 * Reconnects with `Last-Event-ID` set to the last contiguously delivered seq, until run.done / run.error
 * has been delivered or `signal` aborts. Resolves when finished; never rejects on abort.
 */
export async function subscribeRun(baseUrl: string, runId: string, opts: SubscribeRunOptions): Promise<void> {
  const doFetch = opts.fetch ?? fetch;
  const buf = new ReorderBuffer(opts.maxBuffered, (opts.afterSeq ?? -1) + 1);
  const minMs = opts.retryMinMs ?? 250;
  const maxMs = opts.retryMaxMs ?? 5000;
  let finished = false;
  let attempt = 0;

  const deliver = (e: RunEvent) => {
    if (isKnownEvent(e)) opts.onEvent(e);
    else opts.onUnknown?.(e);
    if (e.type === "run.done" || e.type === "run.error") finished = true;
  };

  while (!finished && !opts.signal?.aborted) {
    let err: unknown;
    try {
      const headers: Record<string, string> = { accept: "text/event-stream" };
      const resume = buf.expected - 1;
      if (resume >= 0) headers["last-event-id"] = String(resume);
      const res = await doFetch(`${baseUrl.replace(/\/$/, "")}/v1/runs/${encodeURIComponent(runId)}/events`, {
        headers,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      if (!res.ok || !res.body) throw new Error(`events stream failed: ${res.status}`);
      attempt = 0;
      const parser = new SseParser();
      const dec = new TextDecoder();
      const reader = res.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          for (const m of parser.feed(dec.decode(value, { stream: true }))) {
            let parsed: unknown;
            try {
              parsed = JSON.parse(m.data);
            } catch {
              continue;
            }
            if (!isEnvelope(parsed) || parsed.runId !== runId) continue;
            for (const e of buf.push(parsed as RunEvent)) {
              deliver(e);
              if (finished) buf.flush().forEach(deliver);
            }
            if (finished) return;
          }
        }
      } finally {
        reader.cancel().catch(() => {});
      }
    } catch (e) {
      if (opts.signal?.aborted) return;
      err = e;
    }
    if (finished || opts.signal?.aborted) return;
    attempt += 1;
    opts.onReconnect?.({ attempt, ...(err !== undefined ? { error: err } : {}) });
    await sleep(Math.min(maxMs, minMs * 2 ** (attempt - 1)), opts.signal);
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  });
}
