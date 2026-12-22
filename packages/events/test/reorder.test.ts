import { describe, expect, it } from "vitest";
import type { RunEvent } from "@mye/contracts";
import { ReorderBuffer } from "../src/reorder.js";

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
