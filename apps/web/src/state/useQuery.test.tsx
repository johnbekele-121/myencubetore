import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import { getQueryData, invalidate, mutate, setQueryData, useQuery } from "./useQuery";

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

  it("joins an in-flight request on refetch instead of aborting it (a poll cannot starve itself)", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      let aborted = 0;
      const fetcher = vi.fn((signal: AbortSignal) => {
        calls++;
        signal.addEventListener("abort", () => aborted++);
        return new Promise<number>((resolve) => setTimeout(() => resolve(calls), 2000));
      });
      const { result } = renderHook(() => useQuery("k-dedupe", fetcher));
      for (let i = 0; i < 3; i++) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(600); // slower than the 1.5 s poll would be
          result.current.refetch();
        });
      }
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2500);
      });
      expect(aborted).toBe(0);
      expect(calls).toBe(1);
      expect(result.current.data).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("invalidate supersedes an in-flight request", async () => {
    let n = 0;
    const signals: AbortSignal[] = [];
    const fetcher = vi.fn(async (signal: AbortSignal) => {
      signals.push(signal);
      await new Promise((r) => setTimeout(r, 20));
      return ++n;
    });
    const { result } = renderHook(() => useQuery("k-inval", fetcher));
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    act(() => invalidate("k-inval"));
    expect(signals[0]!.aborted).toBe(true);
    await waitFor(() => expect(result.current.data).toBe(2)); // the superseded request's result (1) is dropped
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("sets updatedAt on success", async () => {
    const { result } = renderHook(() => useQuery("k-upd", async () => 1));
    expect(result.current.updatedAt).toBeUndefined();
    await waitFor(() => expect(result.current.updatedAt).toBeTypeOf("number"));
  });

  it("revalidates mounted keys on window focus once older than staleTime, not before", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      let n = 0;
      const fetcher = vi.fn(async () => ++n);
      const { result } = renderHook(() => useQuery("k-focus", fetcher, { staleTime: 10_000 }));
      await waitFor(() => expect(result.current.data).toBe(1));
      act(() => {
        window.dispatchEvent(new Event("focus"));
      });
      expect(fetcher).toHaveBeenCalledTimes(1); // still fresh
      vi.setSystemTime(Date.now() + 11_000);
      act(() => {
        window.dispatchEvent(new Event("focus"));
      });
      await waitFor(() => expect(result.current.data).toBe(2));
      // visibility change counts too
      vi.setSystemTime(Date.now() + 11_000);
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await waitFor(() => expect(result.current.data).toBe(3));
    } finally {
      vi.useRealTimers();
    }
  });

  it("revalidates every mounted key on online, and ignores unmounted keys", async () => {
    let n = 0;
    const fetcher = vi.fn(async () => ++n);
    const mounted = renderHook(() => useQuery("k-online", fetcher));
    await waitFor(() => expect(mounted.result.current.data).toBe(1));
    const goneFetcher = vi.fn(async () => "x");
    const gone = renderHook(() => useQuery("k-online-gone", goneFetcher));
    await waitFor(() => expect(gone.result.current.data).toBe("x"));
    gone.unmount();
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    await waitFor(() => expect(mounted.result.current.data).toBe(2));
    expect(goneFetcher).toHaveBeenCalledTimes(1);
  });

  it("retries network and 5xx failures with backoff, then succeeds", async () => {
    vi.useFakeTimers();
    try {
      let n = 0;
      const fetcher = vi.fn(async () => {
        n++;
        if (n === 1) throw new ApiError(0, "network error");
        if (n === 2) throw new ApiError(503, "unavailable");
        return "ok";
      });
      const { result } = renderHook(() => useQuery("k-retry", fetcher, { retry: 2 }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(result.current.error).toBeUndefined();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(fetcher).toHaveBeenCalledTimes(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(fetcher).toHaveBeenCalledTimes(3);
      expect(result.current.data).toBe("ok");
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up after the retry budget and never retries a 4xx", async () => {
    vi.useFakeTimers();
    try {
      const down = vi.fn(async () => {
        throw new ApiError(500, "boom");
      });
      const a = renderHook(() => useQuery("k-retry-5xx", down, { retry: 2 }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(down).toHaveBeenCalledTimes(3);
      expect(a.result.current.error?.message).toBe("boom");
      const bad = vi.fn(async () => {
        throw new ApiError(404, "not found");
      });
      const b = renderHook(() => useQuery("k-retry-4xx", bad, { retry: 2 }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(bad).toHaveBeenCalledTimes(1);
      expect(b.result.current.error?.message).toBe("not found");
    } finally {
      vi.useRealTimers();
    }
  });

  it("setQueryData updates every subscriber and supersedes an in-flight fetch; mutate runs the follow-up on success only", async () => {
    let release: (v: string) => void = () => {};
    const fetcher = vi.fn(() => new Promise<string>((r) => (release = r)));
    const { result } = renderHook(() => useQuery<string>("k-set", fetcher));
    await waitFor(() => expect(fetcher).toHaveBeenCalled());
    act(() => setQueryData<string>("k-set", (prev) => `${prev ?? "none"}+local`));
    expect(result.current.data).toBe("none+local");
    expect(result.current.fetching).toBe(false);
    release("older server value");
    await Promise.resolve();
    expect(result.current.data).toBe("none+local");
    expect(getQueryData("k-set")).toBe("none+local");

    const after = vi.fn();
    await expect(mutate(async () => 7, after)).resolves.toBe(7);
    expect(after).toHaveBeenCalledWith(7);
    after.mockClear();
    await expect(mutate(async () => Promise.reject(new Error("no")), after)).rejects.toThrow("no");
    expect(after).not.toHaveBeenCalled();
  });
});
