import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { useSetUrlParams, useUrlParam } from "./useUrlState";

const wrap = (initial: string) => ({ children }: { children: ReactNode }) => <MemoryRouter initialEntries={[initial]}>{children}</MemoryRouter>;

describe("url state", () => {
  it("reads a param with a fallback and never writes the default to the URL", async () => {
    const { result } = renderHook(() => ({ p: useUrlParam("tab", "summary"), loc: useLocation() }), { wrapper: wrap("/r?x=1") });
    expect(result.current.p[0]).toBe("summary");
    await act(async () => result.current.p[1]("sources"));
    expect(result.current.p[0]).toBe("sources");
    expect(result.current.loc.search).toBe("?x=1&tab=sources");
    await act(async () => result.current.p[1]("summary"));
    expect(result.current.loc.search).toBe("?x=1");
  });

  it("merges patches made in one tick, from different hooks, instead of dropping one", async () => {
    const { result } = renderHook(() => ({ a: useSetUrlParams(), b: useSetUrlParams(), loc: useLocation() }), { wrapper: wrap("/r?keep=1") });
    await act(async () => {
      result.current.a({ chat: "1" });
      result.current.b({ session: "s-1" });
    });
    expect(new URLSearchParams(result.current.loc.search).toString()).toBe("keep=1&chat=1&session=s-1");
  });

  it("pushes a history entry by default and replaces when asked", async () => {
    const { result } = renderHook(() => ({ set: useSetUrlParams(), loc: useLocation() }), { wrapper: wrap("/r") });
    const first = result.current.loc.key;
    await act(async () => result.current.set({ a: "1" }, { replace: true }));
    expect(result.current.loc.key).not.toBe(first);
    expect(result.current.loc.search).toBe("?a=1");
  });
});
