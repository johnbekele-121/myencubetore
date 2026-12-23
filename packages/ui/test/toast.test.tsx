import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider, useToast } from "../src/index.js";

function Push({ tone, durationMs }: { tone: "good" | "crit"; durationMs?: number }) {
  const t = useToast();
  return <button onClick={() => t.push({ message: `a ${tone} toast`, tone, ...(durationMs !== undefined ? { durationMs } : {}) })}>push</button>;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("Toast", () => {
  it("dismisses a normal toast after 5 s", () => {
    render(<ToastProvider><Push tone="good" /></ToastProvider>);
    act(() => screen.getByText("push").click());
    expect(screen.getByText("a good toast")).toBeInTheDocument();
    act(() => void vi.advanceTimersByTime(5000));
    expect(screen.queryByText("a good toast")).toBeNull();
  });

  it("keeps an error toast until dismissed", () => {
    render(<ToastProvider><Push tone="crit" /></ToastProvider>);
    act(() => screen.getByText("push").click());
    act(() => void vi.advanceTimersByTime(60_000));
    expect(screen.getByText("a crit toast")).toBeInTheDocument();
    act(() => screen.getByRole("button", { name: "Dismiss notification" }).click());
    expect(screen.queryByText("a crit toast")).toBeNull();
  });

  it("honours an explicit duration on an error toast", () => {
    render(<ToastProvider><Push tone="crit" durationMs={1000} /></ToastProvider>);
    act(() => screen.getByText("push").click());
    act(() => void vi.advanceTimersByTime(1000));
    expect(screen.queryByText("a crit toast")).toBeNull();
  });
});
