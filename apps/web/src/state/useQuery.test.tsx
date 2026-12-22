import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { invalidate, useQuery } from "./useQuery";

describe("useQuery", () => {
  it("fetches once per key, shares the result, and revalidates on invalidate", async () => {
    let n = 0;
    const fetcher = vi.fn(async () => ++n);
    const a = renderHook(() => useQuery("k1", fetcher));
    const b = renderHook(() => useQuery("k1", fetcher));
    await waitFor(() => expect(a.result.current.data).toBe(1));
    expect(b.result.current.data).toBe(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
    act(() => invalidate("k1"));
    expect(a.result.current.data).toBe(1); // stale-while-revalidate
    await waitFor(() => expect(a.result.current.data).toBe(2));
  });

  it("exposes errors, supports refetch, and a null key disables the query", async () => {
    let fail = true;
    const fetcher = vi.fn(async () => {
      if (fail) throw new Error("boom");
      return "ok";
    });
    const { result } = renderHook(() => useQuery("k2", fetcher));
    await waitFor(() => expect(result.current.error?.message).toBe("boom"));
    fail = false;
    act(() => result.current.refetch());
    await waitFor(() => expect(result.current.data).toBe("ok"));
    expect(result.current.error).toBeUndefined();
    const off = renderHook(() => useQuery(null, fetcher));
    expect(off.result.current.loading).toBe(false);
  });
});
