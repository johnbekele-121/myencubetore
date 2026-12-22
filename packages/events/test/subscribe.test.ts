import { describe, expect, it } from "vitest";
import type { RunEvent } from "@mye/contracts";
import { Sequencer } from "../src/publisher.js";
import { subscribeRun } from "../src/subscribe.js";
import { validateRunEvent, validateRunStart } from "../src/validate.js";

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

describe("Sequencer + validators", () => {
  it("stamps seq and validates", () => {
    const e = new Sequencer("r1", 5).next({ type: "text.delta", agentId: "a", text: "hi" });
    expect(e.seq).toBe(5);
    expect(validateRunEvent(e).ok).toBe(true);
    expect(validateRunEvent({ ...e, text: 5 }).ok).toBe(false);
    expect(validateRunStart({ ideaId: "ab" }).ok).toBe(false);
  });
});
