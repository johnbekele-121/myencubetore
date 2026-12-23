import { renderHook, act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { json, mockFetch } from "../test/mockFetch";
import { pollDelayMs, pollRunStatus } from "./pollRunStatus";
import { stopAllRunWatchers, trackRun, watchedRunCount } from "./runWatcher";
import { useRun } from "./runStore";
import { useQuery } from "./useQuery";

const RUN = "run-example-poll";
const IDEA = "idea-example-poll";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  stopAllRunWatchers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function stubRun(states: string[]) {
  let n = 0;
  const f = mockFetch({
    [`GET /v1/runs/${RUN}/events`]: () => json({ error: "gone" }, 404),
    [`GET /v1/runs/${RUN}`]: () => {
      const state = states[Math.min(n++, states.length - 1)];
      return state === "done" ? { runId: RUN, ideaId: IDEA, state, tokensIn: 1, tokensOut: 2, costUsd: 0 } : { runId: RUN, ideaId: IDEA, state };
    },
  });
  vi.stubGlobal("fetch", f);
  return f;
}

describe("pollRunStatus", () => {
  it("backs off 2, 4, 8, 16 then 30 seconds", () => {
    expect([0, 1, 2, 3, 4, 5, 9].map(pollDelayMs)).toEqual([2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  });

  it("polls until the run is done", async () => {
    const f = stubRun(["running", "running", "running", "done"]);
    const ctl = new AbortController();
    const p = pollRunStatus(RUN, ctl.signal);
    await vi.advanceTimersByTimeAsync(1999);
    expect(f.calls.length).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.calls.length).toBe(1);
    await vi.advanceTimersByTimeAsync(4000);
    expect(f.calls.length).toBe(2);
    await vi.advanceTimersByTimeAsync(8000);
    expect(f.calls.length).toBe(3);
    await vi.advanceTimersByTimeAsync(16000);
    await expect(p).resolves.toMatchObject({ state: "done" });
  });

  it("stops on abort", async () => {
    const f = stubRun(["running"]);
    const ctl = new AbortController();
    const p = pollRunStatus(RUN, ctl.signal);
    ctl.abort();
    await expect(p).resolves.toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.calls.length).toBe(0);
  });
});

describe("a live run whose stream is unavailable", () => {
  it("the watcher keeps polling and invalidates when the run ends", async () => {
    stubRun(["running", "running", "done"]); // first call from onFatal, then the poll
    const counts = { n: 0 };
    const q = renderHook(() => useQuery(`runs:${IDEA}`, async () => ++counts.n));
    await vi.advanceTimersByTimeAsync(0);
    expect(q.result.current.data).toBe(1);
    trackRun(IDEA, RUN);
    await vi.advanceTimersByTimeAsync(10);
    expect(watchedRunCount()).toBe(1); // still tracked while running
    await vi.advanceTimersByTimeAsync(2000);
    expect(watchedRunCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(4000);
    expect(watchedRunCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10);
    expect(q.result.current.data).toBe(2);
  });

  it("useRun stays running instead of reporting the run as unavailable, then shows the end state", async () => {
    stubRun(["running", "running", "done"]);
    const r = renderHook(() => useRun(RUN));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(r.result.current.phase).not.toBe("error");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(r.result.current.phase).not.toBe("error");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(r.result.current.phase).toBe("done");
  });
});
