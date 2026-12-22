import { describe, expect, it } from "vitest";
import type { RunEvent } from "@mye/contracts";
import { ReorderBuffer } from "../src/reorder.js";
import { subscribe } from "../src/subscribe.js";
import type { BusAdapter } from "../src/adapters.js";

const ev = (seq: number, type = "text.delta"): RunEvent =>
  ({ runId: "r1", seq, ts: "2026-12-22T00:00:00Z", type, agentId: "market", text: String(seq) }) as RunEvent;

describe("ReorderBuffer", () => {
  it("delivers in seq order and drops duplicates", () => {
    const b = new ReorderBuffer();
    expect(b.push(ev(1))).toEqual([]);
    expect(b.push(ev(0)).map((e) => e.seq)).toEqual([0, 1]);
    expect(b.push(ev(1))).toEqual([]);
    expect(b.push(ev(2)).map((e) => e.seq)).toEqual([2]);
  });
  it("skips a gap once too many events are buffered", () => {
    const b = new ReorderBuffer(2);
    b.push(ev(2));
    b.push(ev(3));
    expect(b.push(ev(4)).map((e) => e.seq)).toEqual([2, 3, 4]);
    expect(b.expected).toBe(5);
  });
});

describe("subscribe", () => {
  it("validates envelopes, reorders, ignores unknown types, flushes on run.done", () => {
    let push: (m: unknown) => void = () => {};
    const adapter: BusAdapter = { subscribe: (_c, on) => ((push = on), () => {}) };
    const got: number[] = [];
    const unknown: string[] = [];
    subscribe(adapter, "r1", (e) => got.push(e.seq), { onUnknown: (e) => unknown.push(e.type) });
    push({ nope: true });
    push(ev(1, "future.event"));
    push(ev(0));
    push(ev(3));
    push({ ...ev(2), type: "run.done", tokensIn: 1, tokensOut: 1, costUsd: 0 });
    expect(got).toEqual([0, 2, 3]);
    expect(unknown).toEqual(["future.event"]);
  });
});
