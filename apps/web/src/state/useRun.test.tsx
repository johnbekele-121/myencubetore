import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FIXTURE_RUN_ID, makeRunEvents } from "../test/fixtures";
import { json, sseResponse } from "../test/mockFetch";
import { useRun } from "./runStore";

afterEach(() => vi.unstubAllGlobals());

describe("useRun", () => {
  it("streams events through @mye/events, reordered by seq", async () => {
    const all = makeRunEvents();
    // out of order on the wire, run.done last (the terminal event flushes whatever is buffered)
    const shuffled = [...all.slice(0, 11).reverse(), all[11]!];
    vi.stubGlobal("fetch", vi.fn(async () => sseResponse(shuffled)));
    const { result } = renderHook(() => useRun(FIXTURE_RUN_ID));
    await waitFor(() => expect(result.current.phase).toBe("done"));
    expect(result.current.personas.market?.text).toBe("Example streamed text.");
    expect(result.current.lastSeq).toBe(11);
  });

  it("is idle without a run id", () => {
    const { result } = renderHook(() => useRun(undefined));
    expect(result.current.phase).toBe("idle");
  });

  it("404 on the stream: no more stream fetches, falls back to a terminal error state", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calls.push(String(url));
      if (String(url).endsWith("/events")) return json({ error: "not found" }, 404);
      return json({ error: "not found" }, 404);
    }));
    const { result } = renderHook(() => useRun(FIXTURE_RUN_ID));
    await waitFor(() => expect(result.current.phase).toBe("error"));
    expect(result.current.error?.message).toBe("This run is no longer available");
    const n = calls.length;
    await new Promise((r) => setTimeout(r, 400));
    expect(calls.length).toBe(n);
    expect(calls.filter((c) => c.endsWith("/events"))).toHaveLength(1);
  });

  it("404 on the stream but the run finished: synthesizes done with totals", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      String(url).endsWith("/events")
        ? json({ error: "gone" }, 404)
        : json({ runId: FIXTURE_RUN_ID, ideaId: "i", state: "done", startedAt: "2026-01-01T00:00:00Z", tokensIn: 5, tokensOut: 7, costUsd: 0.5, costKnown: true, failed: ["market"] }),
    ));
    const { result } = renderHook(() => useRun(FIXTURE_RUN_ID));
    await waitFor(() => expect(result.current.phase).toBe("done"));
    expect(result.current.totals).toEqual({ tokensIn: 5, tokensOut: 7, costUsd: 0.5, costKnown: true });
    expect(result.current.failed).toEqual(["market"]);
  });

  it("404 on the stream but the run errored: terminal error with its message", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      String(url).endsWith("/events")
        ? json({ error: "gone" }, 404)
        : json({ runId: FIXTURE_RUN_ID, ideaId: "i", state: "error", startedAt: "2026-01-01T00:00:00Z", error: { code: "provider", message: "provider down" } }),
    ));
    const { result } = renderHook(() => useRun(FIXTURE_RUN_ID));
    await waitFor(() => expect(result.current.phase).toBe("error"));
    expect(result.current.error).toEqual({ code: "provider", message: "provider down" });
  });
});
