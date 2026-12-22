import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FIXTURE_RUN_ID, makeRunEvents } from "../test/fixtures";
import { sseResponse } from "../test/mockFetch";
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
});
