import type { RunEvent } from "@mye/contracts";
import { describe, expect, it } from "vitest";
import { FIXTURE_RUN_ID, makeRunEvents } from "../test/fixtures";
import { appendBounded, initialRunState, MAX_TEXT_CHARS, MAX_TOOL_CALLS, personaList, runReducer, type RunState } from "./runStore";

const feed = (events: RunEvent[], s: RunState = initialRunState(FIXTURE_RUN_ID)) => events.reduce((st, event) => runReducer(st, { type: "event", event }), s);
const ev = (seq: number, rest: Record<string, unknown>) => ({ runId: FIXTURE_RUN_ID, seq, ts: "2026-01-01T00:00:00.000Z", ...rest }) as RunEvent;

describe("runReducer", () => {
  it("folds a full run", () => {
    const s = feed(makeRunEvents());
    expect(s.phase).toBe("done");
    expect(s.order).toEqual(["market", "compliance"]);
    expect(s.personas.market).toMatchObject({ status: "done", text: "Example streamed text.", durationMs: 900 });
    expect(s.personas.market?.tools).toEqual([{ callId: "c1", tool: "web_search", summary: "example query", state: "ok", ms: 120 }]);
    expect(s.totals).toEqual({ tokensIn: 1200, tokensOut: 800, costUsd: 0.02, costKnown: true });
    expect(s.lastSeq).toBe(11);
  });

  it("marks failed personas and unknown cost", () => {
    const s = feed(makeRunEvents(FIXTURE_RUN_ID, { fail: true }));
    expect(s.personas.compliance).toMatchObject({ status: "failed", error: "example failure" });
    expect(s.failed).toEqual(["compliance"]);
    expect(personaList(s).map((p) => p.id)).toEqual(["market", "compliance"]);
    const unknown = feed([ev(0, { type: "run.done", tokensIn: 1, tokensOut: 1, costUsd: 0, costKnown: false })]);
    expect(unknown.totals?.costKnown).toBe(false);
  });

  it("records run.error and ignores unknown types and other runs", () => {
    const s = feed([ev(0, { type: "future.thing" }), { ...ev(1, { type: "agent.started", agentId: "x" }), runId: "other" } as RunEvent, ev(2, { type: "run.error", code: "budget", message: "over budget" })]);
    expect(s.phase).toBe("error");
    expect(s.error).toEqual({ code: "budget", message: "over budget" });
    expect(s.order).toEqual([]);
  });

  it("bounds streamed text to ~8 KB and tool calls to 50", () => {
    let s = initialRunState(FIXTURE_RUN_ID);
    s = feed([ev(0, { type: "agent.started", agentId: "market" })], s);
    for (let i = 0; i < 20; i++) s = feed([ev(1 + i, { type: "text.delta", agentId: "market", text: "x".repeat(1000) })], s);
    expect(s.personas.market?.text.length).toBe(MAX_TEXT_CHARS);
    expect(s.personas.market?.textTruncated).toBe(true);
    for (let i = 0; i < 80; i++) s = feed([ev(100 + i, { type: "tool.call", agentId: "market", callId: `c${i}`, tool: "t", summary: "s" })], s);
    const tools = s.personas.market?.tools ?? [];
    expect(tools).toHaveLength(MAX_TOOL_CALLS);
    expect(tools.at(-1)?.callId).toBe("c79");
  });

  it("does not start truncated text on a split surrogate pair", () => {
    const { text } = appendBounded("", "😀".repeat(MAX_TEXT_CHARS));
    expect(text.length).toBeLessThanOrEqual(MAX_TEXT_CHARS);
    expect(text.charCodeAt(0)).toBeLessThan(0xdc00);
  });

  it("tracks patches and versions", () => {
    const s = feed([
      ev(0, { type: "report.patch.proposed", patch: { ideaId: "i", baseVersion: 1, author: { kind: "persona", id: "market" }, reason: "example", ops: [{ op: "setThesis", thesis: "t" }] } }),
      ev(1_000_002, { type: "report.version.created", ideaId: "i", version: 2, overallBefore: 6, overallAfter: 6.2, changed: ["market"] }),
    ]);
    expect(s.patches).toEqual([{ persona: "market", reason: "example", ops: 1, baseVersion: 1 }]);
    expect(s.versions[0]).toMatchObject({ version: 2, overallAfter: 6.2 });
    expect(s.lastSeq).toBe(0);
  });

  it("run.error settles queued and running personas as failed", () => {
    const s = feed([
      ev(0, { type: "run.started", mode: "agent", agents: ["market", "compliance", "finance"] }),
      ev(1, { type: "agent.started", agentId: "market" }),
      ev(2, { type: "agent.started", agentId: "finance" }),
      ev(3, { type: "agent.done", agentId: "finance", ok: true, durationMs: 5 }),
      ev(4, { type: "run.error", code: "internal", message: "orchestrator crashed" }),
    ]);
    expect(s.phase).toBe("error");
    expect(s.personas.market).toMatchObject({ status: "failed", error: "orchestrator crashed" });
    expect(s.personas.compliance).toMatchObject({ status: "failed", error: "orchestrator crashed" });
    expect(s.personas.finance?.status).toBe("done");
    expect(s.failed.sort()).toEqual(["compliance", "market"]);
  });
});
