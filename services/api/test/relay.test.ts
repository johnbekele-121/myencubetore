import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RunEvent } from "@mye/contracts";
import { EventRelay, EventValidationError, relayPublisher } from "../src/relay/index.js";
import { SqliteRepo, type StoredEvent } from "../src/repo-sqlite.js";

const TS = "2026-12-22T00:00:00.000Z";
const delta = (seq: number, runId = "run-1"): RunEvent => ({ runId, seq, ts: TS, type: "text.delta", agentId: "market", text: `t${seq}` }) as RunEvent;
const started = (seq = 0, runId = "run-1"): RunEvent => ({ runId, seq, ts: TS, type: "run.started", mode: "agent", agents: ["market"] }) as RunEvent;
const done = (seq: number, runId = "run-1"): RunEvent => ({ runId, seq, ts: TS, type: "run.done", tokensIn: 10, tokensOut: 20, costUsd: 0.5 }) as RunEvent;

async function take(sub: AsyncIterable<StoredEvent>, n?: number): Promise<number[]> {
  const out: number[] = [];
  if (n === 0) return out;
  for await (const e of sub) {
    out.push(e.seq);
    if (n !== undefined && out.length >= n) break;
  }
  return out;
}
const tick = () => new Promise((r) => setTimeout(r, 5));

let repo: SqliteRepo;
let relay: EventRelay;
beforeEach(() => {
  repo = new SqliteRepo(":memory:");
  relay = new EventRelay(repo, { maxQueue: 50 });
});
afterEach(() => {
  relay.close();
  repo.close();
});

describe("EventRelay", () => {
  it("stores events idempotently and fans out to live subscribers", async () => {
    const sub = relay.subscribe("run-1");
    await tick();
    expect(relay.ingest([started(0), delta(1)])).toBe(2);
    expect(relay.ingest([delta(1), delta(2)])).toBe(1); // duplicate seq ignored by the log
    expect(repo.eventsSince("run-1", -1).map((e) => e.seq)).toEqual([0, 1, 2]);
    relay.ingest([done(3)]);
    expect(await take(sub)).toEqual([0, 1, 2, 3]);
  });

  it("rejects the whole batch when one event is invalid and reports its index", () => {
    const bad = { ...delta(1), text: 42 };
    try {
      relay.ingest([delta(0), bad]);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(EventValidationError);
      expect((e as EventValidationError).index).toBe(1);
    }
    expect(repo.eventsSince("run-1", -1)).toEqual([]);
  });

  it("replays stored events then goes live", async () => {
    relay.ingest([started(0), delta(1), delta(2)]);
    const sub = relay.subscribe("run-1", 0);
    relay.ingest([delta(3), done(4)]);
    expect(await take(sub)).toEqual([1, 2, 3, 4]);
  });

  it("has no gap or duplicate when events arrive during replay", async () => {
    const big = Array.from({ length: 450 }, (_, i) => delta(i));
    relay = new EventRelay(repo, { maxQueue: 1000 });
    relay.ingest(big);
    const sub = relay.subscribe("run-1");
    // arrives while the (async) replay is still paging
    relay.ingest([delta(450), delta(451)]);
    await tick();
    relay.ingest([delta(452), done(453)]);
    const got = await take(sub);
    expect(got).toEqual(Array.from({ length: 454 }, (_, i) => i));
  });

  it("resumes after a Last-Event-ID style cursor", async () => {
    relay.ingest([started(0), delta(1), delta(2), done(3)]);
    expect(await take(relay.subscribe("run-1", 1))).toEqual([2, 3]);
  });

  it("closes a finished run's stream after its terminal event", async () => {
    relay.ingest([started(0), done(1)]);
    expect(await take(relay.subscribe("run-1"))).toEqual([0, 1]);
  });

  it("delivers a lower-seq terminal event that arrives after a high-seq api event", async () => {
    const sub = relay.subscribe("run-1");
    await tick();
    relay.ingest([started(0)]);
    relay.ingest([{ runId: "run-1", seq: 1_000_001, ts: TS, type: "report.version.created", ideaId: "x", version: 1, overallAfter: 7 } as RunEvent]);
    relay.ingest([done(5)]);
    expect(await take(sub)).toEqual([0, 1_000_001, 5]);
  });

  it("drops a slow subscriber instead of growing memory", async () => {
    const sub = relay.subscribe("run-1");
    await tick();
    for (let i = 0; i < 500; i++) relay.ingest([delta(i)]); // consumer never reads
    expect(sub.dropped).toBe(true);
    expect(sub.size).toBeLessThanOrEqual(50);
    expect(relay.subscriberCount).toBe(0);
    expect(await sub.next()).toBeNull();
  });

  it("drops a subscriber whose replay-time backlog overflows", async () => {
    const sub = relay.subscribe("run-1");
    for (let i = 0; i < 200; i++) relay.ingest([delta(i)]); // synchronous burst while replay has not started
    expect(sub.dropped).toBe(true);
  });

  it("updates the runs table on run.started and run.done", () => {
    repo.putRun({ id: "run-1", ideaId: "shiftplate", userId: "local", state: "queued", status: {}, createdAt: TS, updatedAt: TS });
    relay.ingest([started(0)]);
    expect(repo.getRun("run-1")?.state).toBe("running");
    relay.ingest([done(1)]);
    const r = repo.getRun("run-1")!;
    expect(r.state).toBe("done");
    expect(r.ideaId).toBe("shiftplate");
    expect(r.status).toMatchObject({ tokensIn: 10, tokensOut: 20, costUsd: 0.5 });
  });

  it("records run.error", () => {
    relay.ingest([{ runId: "run-2", seq: 0, ts: TS, type: "run.error", code: "budget", message: "over budget" } as RunEvent]);
    expect(repo.getRun("run-2")).toMatchObject({ state: "error", status: { error: { code: "budget" } } });
  });

  it("purges events older than 30 days", () => {
    const old = { ...delta(0), ts: "2026-01-01T00:00:00.000Z" };
    relay.ingest([old, delta(1)]);
    const r = new EventRelay(repo, { now: () => new Date("2026-12-22T00:00:00Z") });
    expect(r.purge()).toBe(1);
    expect(repo.eventsSince("run-1", -1).map((e) => e.seq)).toEqual([1]);
  });

  it("relayPublisher feeds the relay in-process", async () => {
    await relayPublisher(relay).publish("run-1", [delta(0)]);
    expect(repo.eventsSince("run-1", -1)).toHaveLength(1);
  });
});
