import { describe, expect, it } from "vitest";
import type { RunEvent } from "@mye/contracts";
import { Sequencer } from "../src/publisher.js";
import { API_SEQ_BASE, subscribeRun } from "../src/subscribe.js";
import * as index from "../src/index.js";
import { validateRunEvent, validateRunStart } from "@mye/events/validate";

const ev = (seq: number, type = "text.delta"): RunEvent =>
  (type === "run.done"
    ? { runId: "r1", seq, ts: "2026-12-22T00:00:00Z", type, tokensIn: 1, tokensOut: 1, costUsd: 0 }
    : { runId: "r1", seq, ts: "2026-12-22T00:00:00Z", type, agentId: "market", text: String(seq) }) as RunEvent;

const frame = (e: RunEvent) => `id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;

function streamOf(chunks: string[], end: "close" | "error" = "close"): Response {
  const enc = new TextEncoder();
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (i < chunks.length) c.enqueue(enc.encode(chunks[i++]));
      else if (end === "error") c.error(new Error("boom"));
      else c.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

describe("subscribeRun", () => {
  it("delivers in seq order, drops duplicates, ignores unknown types, stops at run.done", async () => {
    const got: number[] = [];
    const unknown: string[] = [];
    const unk = { runId: "r1", seq: 3, ts: "2026-12-22T00:00:00Z", type: "future.thing" } as unknown as RunEvent;
    const f = (async () => streamOf([frame(ev(1)) + frame(ev(0)).slice(0, 10), frame(ev(0)).slice(10) + frame(ev(1)) + frame(ev(2)) + frame(unk) + frame(ev(4, "run.done"))])) as typeof fetch;
    await subscribeRun("http://x", "r1", { fetch: f, onEvent: (e) => got.push(e.seq), onUnknown: (e) => unknown.push(e.type) });
    expect(got).toEqual([0, 1, 2, 4]);
    expect(unknown).toEqual(["future.thing"]);
  });

  it("reconnects with Last-Event-ID of the last contiguous seq", async () => {
    const seen: (string | undefined)[] = [];
    let n = 0;
    const f = (async (_u: string, init?: RequestInit) => {
      seen.push((init?.headers as Record<string, string>)["last-event-id"]);
      return n++ === 0 ? streamOf([frame(ev(0)) + frame(ev(1))], "error") : streamOf([frame(ev(1)) + frame(ev(2)) + frame(ev(3, "run.done"))]);
    }) as unknown as typeof fetch;
    const got: number[] = [];
    await subscribeRun("http://x", "r1", { fetch: f, retryMinMs: 1, onEvent: (e) => got.push(e.seq) });
    expect(seen).toEqual([undefined, "1"]);
    expect(got).toEqual([0, 1, 2, 3]);
  });

  it("honours afterSeq and abort", async () => {
    const seen: (string | undefined)[] = [];
    const ac = new AbortController();
    const f = (async (_u: string, init?: RequestInit) => {
      seen.push((init?.headers as Record<string, string>)["last-event-id"]);
      ac.abort();
      throw new Error("aborted");
    }) as unknown as typeof fetch;
    await subscribeRun("http://x", "r1", { fetch: f, afterSeq: 7, signal: ac.signal, onEvent: () => {} });
    expect(seen).toEqual(["7"]);
  });
});

const verEv = (v: number) =>
  ({ runId: "r1", seq: API_SEQ_BASE + v, ts: "2026-12-22T00:00:00Z", type: "report.version.created", agentId: "api", text: "v" }) as unknown as RunEvent;

describe("fatal statuses", () => {
  const status = (n: number) => new Response("x", { status: n });

  it("404 stops after one request and calls onFatal", async () => {
    let calls = 0;
    const fatal: number[] = [];
    const f = (async () => (calls++, status(404))) as unknown as typeof fetch;
    await subscribeRun("http://x", "r1", { fetch: f, retryMinMs: 1, onEvent: () => {}, onFatal: (i) => fatal.push(i.status) });
    expect(calls).toBe(1);
    expect(fatal).toEqual([404]);
  });

  it("429 retries a bounded number of times then gives up", async () => {
    let calls = 0;
    const fatal: number[] = [];
    const f = (async () => (calls++, status(429))) as unknown as typeof fetch;
    await subscribeRun("http://x", "r1", { fetch: f, retryMinMs: 1, retryMaxMs: 1, maxRateLimitAttempts: 3, onEvent: () => {}, onFatal: (i) => fatal.push(i.status) });
    expect(calls).toBe(4);
    expect(fatal).toEqual([429]);
  });

  it("transient 500 and 408 still reconnect", async () => {
    const codes = [500, 408];
    let n = 0;
    const f = (async () => (n < codes.length ? status(codes[n++]!) : streamOf([frame(ev(0)) + frame(ev(1, "run.done"))]))) as unknown as typeof fetch;
    const got: number[] = [];
    let fatal = false;
    await subscribeRun("http://x", "r1", { fetch: f, retryMinMs: 1, onEvent: (e) => got.push(e.seq), onFatal: () => (fatal = true) });
    expect(got).toEqual([0, 1]);
    expect(fatal).toBe(false);
  });
});

describe("gaps and lanes", () => {
  it("gap at 5 then terminal at 8: delivers all, terminal last, finishes without reconnect", async () => {
    let calls = 0;
    const f = (async () => (calls++, streamOf([[0, 1, 2, 3, 4, 6, 7].map((n) => frame(ev(n))).join("") + frame(ev(8, "run.done"))]))) as typeof fetch;
    const got: number[] = [];
    await subscribeRun("http://x", "r1", { fetch: f, retryMinMs: 1, onEvent: (e) => got.push(e.seq) });
    expect(got).toEqual([0, 1, 2, 3, 4, 6, 7, 8]);
    expect(calls).toBe(1);
  });

  it("skips a head gap after the timeout", async () => {
    const f = (async (_u: string, init?: RequestInit) => {
      const enc = new TextEncoder();
      let sent = false;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(c) {
            if (!sent) {
              sent = true;
              c.enqueue(enc.encode(frame(ev(0)) + frame(ev(2))));
            } else
              return new Promise<void>((res) => {
                init?.signal?.addEventListener("abort", () => (c.close(), res()), { once: true });
              });
          },
        }),
      );
    }) as unknown as typeof fetch;
    const ac = new AbortController();
    const got: number[] = [];
    await subscribeRun("http://x", "r1", {
      fetch: f,
      gapTimeoutMs: 20,
      signal: ac.signal,
      onEvent: (e) => {
        got.push(e.seq);
        if (e.seq === 2) ac.abort();
      },
    });
    expect(got).toEqual([0, 2]);
  });

  it("delivers api-lane events immediately and deduped", async () => {
    const f = (async () => streamOf([frame(ev(0)) + frame(verEv(1)) + frame(verEv(1)) + frame(ev(2)) + frame(ev(3, "run.done"))])) as typeof fetch;
    const got: number[] = [];
    await subscribeRun("http://x", "r1", { fetch: f, onEvent: (e) => got.push(e.seq) });
    expect(got).toEqual([0, API_SEQ_BASE + 1, 2, 3]);
  });

  it("api-lane event arriving while run lane has a gap is not held", async () => {
    const f = (async () => streamOf([frame(ev(0)) + frame(ev(2)) + frame(verEv(1)) + frame(ev(3, "run.done"))])) as typeof fetch;
    const got: number[] = [];
    await subscribeRun("http://x", "r1", { fetch: f, onEvent: (e) => got.push(e.seq) });
    expect(got).toEqual([0, API_SEQ_BASE + 1, 2, 3]);
  });

  it("replay chunk with run.done followed by a version event delivers both", async () => {
    const f = (async () => streamOf([frame(ev(0)) + frame(ev(1, "run.done")) + frame(verEv(1))])) as typeof fetch;
    const got: number[] = [];
    await subscribeRun("http://x", "r1", { fetch: f, onEvent: (e) => got.push(e.seq) });
    expect(got).toEqual([0, 1, API_SEQ_BASE + 1]);
  });

  it("resumes from the highest delivered run-lane seq, ignoring api lane", async () => {
    const seen: (string | undefined)[] = [];
    let n = 0;
    const f = (async (_u: string, init?: RequestInit) => {
      seen.push((init?.headers as Record<string, string>)["last-event-id"]);
      return n++ === 0
        ? streamOf([frame(ev(0)) + frame(ev(1)) + frame(verEv(1)) + frame(ev(3))], "error")
        : streamOf([frame(ev(3)) + frame(ev(4, "run.done"))]);
    }) as unknown as typeof fetch;
    const got: number[] = [];
    await subscribeRun("http://x", "r1", { fetch: f, retryMinMs: 1, gapTimeoutMs: 60_000, onEvent: (e) => got.push(e.seq) });
    expect(seen[0]).toBeUndefined();
    expect(seen[1]).toBe("1");
    expect(got).toEqual([0, 1, API_SEQ_BASE + 1, 3, 4]);
  });

  it("index no longer exports validators", () => {
    expect("validateRunEvent" in index).toBe(false);
    expect(typeof index.API_SEQ_BASE).toBe("number");
  });
});

describe("Sequencer + validators", () => {
  it("stamps seq and validates", () => {
    const e = new Sequencer("r1", 5).next({ type: "text.delta", agentId: "a", text: "hi" });
    expect(e.seq).toBe(5);
    expect(validateRunEvent(e).ok).toBe(true);
    expect(validateRunEvent({ ...e, text: 5 }).ok).toBe(false);
    expect(validateRunStart({ ideaId: "ab" }).ok).toBe(false);
  });
});
