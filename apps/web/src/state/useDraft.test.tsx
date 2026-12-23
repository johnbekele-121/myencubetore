import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MAX_DRAFT_CHARS, readDraft, useDraft } from "./useDraft";

describe("useDraft", () => {
  it("persists to sessionStorage, restores on a fresh mount, and clears", () => {
    const a = renderHook(() => useDraft("t:a"));
    act(() => a.result.current[1]("hello"));
    expect(a.result.current[0]).toBe("hello");
    a.unmount();
    const b = renderHook(() => useDraft("t:a"));
    expect(b.result.current[0]).toBe("hello");
    act(() => b.result.current[2]());
    expect(b.result.current[0]).toBe("");
    expect(readDraft("t:a")).toBe("");
    expect(sessionStorage.length).toBe(0);
  });

  it("keeps drafts per key and re-reads when the key changes (another idea)", () => {
    const { result, rerender } = renderHook(({ k }) => useDraft(k), { initialProps: { k: "idea:A" } });
    act(() => result.current[1]("draft for A"));
    rerender({ k: "idea:B" });
    expect(result.current[0]).toBe("");
    act(() => result.current[1]("draft for B"));
    rerender({ k: "idea:A" });
    expect(result.current[0]).toBe("draft for A");
  });

  it("bounds what is stored and uses a versioned prefix", () => {
    const { result } = renderHook(() => useDraft("t:big"));
    act(() => result.current[1]("x".repeat(MAX_DRAFT_CHARS + 500)));
    expect(readDraft("t:big")).toHaveLength(MAX_DRAFT_CHARS);
    expect(sessionStorage.key(0)).toMatch(/^mye\.v1\.draft:/);
  });
});
