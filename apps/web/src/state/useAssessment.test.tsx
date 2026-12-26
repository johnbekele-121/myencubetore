import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Assessment, Report } from "@mye/contracts";

// a plain function (not vi.fn) so a rejected promise is only seen by the hook under test
let impl: (r: Report) => Promise<Assessment> = () => new Promise(() => {});
const assessReport = { mockReset: () => { impl = () => new Promise(() => {}); }, mockResolvedValueOnce: (v: Assessment) => ({ mockReturnValueOnce: (p: Promise<Assessment>) => { const q = [Promise.resolve(v), p]; impl = () => q.shift() as Promise<Assessment>; } }), mockReturnValueOnce: (a: Promise<Assessment>) => ({ mockReturnValueOnce: (b: Promise<Assessment>) => { const q = [a, b]; impl = () => q.shift() as Promise<Assessment>; } }), mockReturnValue: (p: Promise<Assessment>) => { impl = () => p; } };
vi.mock("../lib/engine", () => ({ assessReport: (r: Report) => impl(r) }));

import { SCENARIOS } from "../test/scoring";
import { useBrowserAssessment } from "./useAssessment";

const fake = (verdict: Assessment["verdict"]) => ({ verdict }) as Assessment;
const deferred = () => {
  let resolve!: (a: Assessment) => void;
  const promise = new Promise<Assessment>((r) => (resolve = r));
  return { promise, resolve };
};

beforeEach(() => assessReport.mockReset());

describe("useBrowserAssessment", () => {
  it("never returns the previous report's result for a new report", async () => {
    const a = SCENARIOS.go();
    const b = SCENARIOS.conditional();
    const second = deferred();
    assessReport.mockResolvedValueOnce(fake("go")).mockReturnValueOnce(second.promise);
    const { result, rerender } = renderHook(({ r }: { r: Report }) => useBrowserAssessment(r), { initialProps: { r: a } });
    expect(result.current.state).toBe("loading");
    await waitFor(() => expect(result.current.state).toBe("ready"));
    rerender({ r: b });
    // the very render after the change must not show a's verdict
    expect(result.current.state).toBe("loading");
    await act(async () => second.resolve(fake("conditional")));
    expect(result.current).toMatchObject({ state: "ready", assessment: { verdict: "conditional" } });
  });

  it("drops a late answer for an older report", async () => {
    const first = deferred();
    const second = deferred();
    assessReport.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { result, rerender } = renderHook(({ r }: { r: Report }) => useBrowserAssessment(r), { initialProps: { r: SCENARIOS.go() } });
    rerender({ r: SCENARIOS.conditional() });
    await act(async () => first.resolve(fake("go")));
    expect(result.current.state).toBe("loading");
    await act(async () => second.resolve(fake("conditional")));
    expect(result.current).toMatchObject({ state: "ready", assessment: { verdict: "conditional" } });
  });

  it("is loading while idle and unavailable when the engine fails", async () => {
    const { result, rerender } = renderHook(({ r }: { r: Report | null }) => useBrowserAssessment(r), { initialProps: { r: null as Report | null } });
    expect(result.current.state).toBe("loading");
    let fail!: (e: Error) => void;
    const failing = new Promise<Assessment>((_, reject) => (fail = reject));
    failing.catch(() => undefined);
    assessReport.mockReturnValue(failing);
    rerender({ r: SCENARIOS.go() });
    expect(result.current.state).toBe("loading");
    fail(new Error("no wasm"));
    await waitFor(() => expect(result.current.state).toBe("unavailable"));
    expect(result.current.state).toBe("unavailable");
  });
});
