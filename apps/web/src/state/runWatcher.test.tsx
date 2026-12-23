import { act, render, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunEvent } from "@mye/contracts";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { json, mockFetch, sseResponse } from "../test/mockFetch";
import { stopAllRunWatchers, trackRun, useRunWatcher, watchedRunCount } from "./runWatcher";
import { useQuery } from "./useQuery";

afterEach(() => vi.unstubAllGlobals());

const RUN = "run-example-1";
const IDEA = "idea-example";
const ev = (seq: number, rest: Record<string, unknown>) => ({ runId: RUN, seq, ts: "2026-01-01T00:00:00.000Z", ...rest }) as RunEvent;
const started = ev(0, { type: "run.started", mode: "full", agents: ["market"] });
const done = ev(1, { type: "run.done", tokensIn: 1, tokensOut: 1, costUsd: 0 });

function watchKeys(counts: Record<string, number>, keys: string[]) {
  return keys.map((k) =>
    renderHook(() =>
      useQuery(k, async () => {
        counts[k] = (counts[k] ?? 0) + 1;
        return counts[k];
      }),
    ),
  );
}

describe("run watcher", () => {
  it("invalidates the idea domain when a tracked run ends, with no page mounted for the run", async () => {
    vi.stubGlobal("fetch", mockFetch({ [`GET /v1/runs/${RUN}/events`]: () => sseResponse([started, done]) }));
    const counts: Record<string, number> = {};
    const hooks = watchKeys(counts, ["ideas", `idea:${IDEA}`, `report:${IDEA}:latest`, `stages:${IDEA}:state`, `runs:${IDEA}`, `questions:${IDEA}`]);
    await waitFor(() => hooks.forEach((h) => expect(h.result.current.data).toBe(1)));
    trackRun(IDEA, RUN);
    await waitFor(() => hooks.forEach((h) => expect(h.result.current.data).toBe(2)));
    expect(watchedRunCount()).toBe(0); // finished runs are released
  });

  it("refreshes the report when a version is created mid-run, and tracks a run once", async () => {
    let opens = 0;
    const version = ev(1_000_001, { type: "report.version.created", version: 2, overallAfter: 5, changed: [] });
    vi.stubGlobal(
      "fetch",
      mockFetch({
        [`GET /v1/runs/${RUN}/events`]: () => {
          opens++;
          return new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode(`id: 1000001\nevent: report.version.created\ndata: ${JSON.stringify(version)}\n\n`)) }), { status: 200, headers: { "content-type": "text/event-stream" } });
        },
      }),
    );
    const counts: Record<string, number> = {};
    const hooks = watchKeys(counts, [`report:${IDEA}:latest`, `runs:${IDEA}`]);
    await waitFor(() => hooks.forEach((h) => expect(h.result.current.data).toBe(1)));
    trackRun(IDEA, RUN);
    trackRun(IDEA, RUN);
    await waitFor(() => expect(hooks[0]!.result.current.data).toBe(2));
    expect(hooks[1]!.result.current.data).toBe(1); // run still going: runs list untouched
    expect(opens).toBe(1);
    expect(watchedRunCount()).toBe(1);
    stopAllRunWatchers();
    expect(watchedRunCount()).toBe(0);
  });

  it("falls back to the status endpoint when the stream is gone, and treats a finished run as terminal", async () => {
    vi.stubGlobal(
      "fetch",
      mockFetch({
        [`GET /v1/runs/${RUN}/events`]: () => json({ error: "gone" }, 404),
        [`GET /v1/runs/${RUN}`]: { runId: RUN, ideaId: IDEA, state: "done", startedAt: "2026-01-01T00:00:00Z" },
      }),
    );
    const counts: Record<string, number> = {};
    const hooks = watchKeys(counts, ["ideas"]);
    await waitFor(() => expect(hooks[0]!.result.current.data).toBe(1));
    trackRun(IDEA, RUN);
    await waitFor(() => expect(hooks[0]!.result.current.data).toBe(2));
  });

  it("useRunWatcher picks up a run that is already active when the idea screen loads", async () => {
    const f = mockFetch({
      "GET /v1/runs": [{ runId: RUN, ideaId: IDEA, state: "running", startedAt: "2026-01-01T00:00:00Z" }],
      [`GET /v1/runs/${RUN}/events`]: () => sseResponse([started, done]),
    });
    vi.stubGlobal("fetch", f);
    const counts: Record<string, number> = {};
    const hooks = watchKeys(counts, [`report:${IDEA}:latest`]);
    await waitFor(() => expect(hooks[0]!.result.current.data).toBe(1));
    function Probe() {
      useRunWatcher(IDEA);
      return null;
    }
    render(
      <MemoryRouter>
        <Routes>
          <Route path="*" element={<Probe />} />
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(hooks[0]!.result.current.data).toBe(2));
    expect(f.calls.some((c) => c.url === `/v1/runs/${RUN}/events`)).toBe(true);
    await act(async () => {});
  });
});
