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

  it("reports loading on the very first render of an enabled key", async () => {
    const seen: boolean[] = [];
    const { result } = renderHook(() => {
      const r = useQuery("k-first", async () => "v");
      seen.push(r.loading);
      return r;
    });
    expect(seen[0]).toBe(true);
    expect(result.current.data).toBeUndefined();
    await waitFor(() => expect(result.current.data).toBe("v"));
    expect(result.current.loading).toBe(false);
  });

  it("refetches a cached error when a component mounts again", async () => {
    let fail = true;
    const fetcher = vi.fn(async () => {
      if (fail) throw new Error("boom");
      return "ok";
    });
    const first = renderHook(() => useQuery("k-err", fetcher));
    await waitFor(() => expect(first.result.current.error?.message).toBe("boom"));
    first.unmount();
    fail = false;
    const second = renderHook(() => useQuery("k-err", fetcher));
    await waitFor(() => expect(second.result.current.data).toBe("ok"));
    expect(second.result.current.error).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
