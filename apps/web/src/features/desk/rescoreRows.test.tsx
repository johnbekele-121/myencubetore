import { act, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { Question, Rescore } from "@mye/contracts";
import { FIXTURE_IDEA_ID, FIXTURE_RUN_ID, makePersonaCards, makeRunEvents, makeRunStatus } from "../../test/fixtures";
import { mockFetch, sseResponse } from "../../test/mockFetch";
import { SCENARIOS, storedFor } from "../../test/scoring";
import { RESCORE_POLL_MS } from "../../state/useRescoreFollow";
import Desk from "./index";

vi.mock("../../lib/engine", async () => {
  const { assess } = await import("@mye/engine");
  return { assessReport: async (r: Parameters<typeof assess>[0]) => assess(r) };
});

const RESCORE_RUN = "rescore-0123456789ab";
const q = (id: string, rescore?: Rescore): Question => ({
  id,
  ideaId: FIXTURE_IDEA_ID,
  by: "market",
  dimension: "market",
  question: "Example question?",
  why: "Example reason.",
  rubric: ["A", "B", "C", "D"],
  status: "accepted",
  createdAt: "2026-01-01T00:00:00.000Z",
  ...(rescore ? { rescore } : {}),
});

function setup(rescore: Rescore | undefined, url = `/ideas/${FIXTURE_IDEA_ID}/desk`, overrides: Record<string, unknown> = {}) {
  vi.stubGlobal(
    "fetch",
    mockFetch({
      "GET /v1/personas": makePersonaCards(),
      "GET /v1/runs": [makeRunStatus({ runId: RESCORE_RUN, startedAt: "2026-02-01T00:00:00.000Z", state: "running" }), makeRunStatus()],
      [`GET /v1/runs/${FIXTURE_RUN_ID}/events`]: () => sseResponse(makeRunEvents()),
      [`GET /v1/runs/${RESCORE_RUN}/events`]: () => new Response(new ReadableStream(), { status: 200, headers: { "content-type": "text/event-stream" } }),
      [`GET /v1/ideas/${FIXTURE_IDEA_ID}/questions`]: { ideaId: FIXTURE_IDEA_ID, questions: [q("q-1", rescore), q("q-2", rescore)] },
      [`GET /v1/reports/${FIXTURE_IDEA_ID}/versions/latest`]: storedFor(SCENARIOS.conditional(), { withAssessment: true }),
      ...(overrides as object),
    } as never),
  );
  render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/ideas/:ideaId/desk" element={<Desk />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("desk re-score rows", () => {
  it("shows one compact row with persona, state and result, and keeps the pipeline run on the desk", async () => {
    setup({ status: "done", dimensionKey: "market", runId: RESCORE_RUN, attempts: 1, scoreBefore: 6, scoreAfter: 7, fromVersion: 1, toVersion: 2 });
    const rows = await screen.findByRole("region", { name: "Re-scores" });
    const row = await within(rows).findByText("Re-score: Market size");
    const li = row.closest("li") as HTMLElement;
    expect(within(li).getByText("Done")).toBeInTheDocument();
    expect(li).toHaveTextContent("6 → 7");
    expect(within(rows).getAllByRole("listitem")).toHaveLength(1); // one run, though two questions share it
    // the pipeline run is still the one shown (the re-score run is newer but is not a pipeline)
    expect(await screen.findByRole("heading", { name: "Wave 1 · research" })).toBeInTheDocument();
  });

  it("a failed row says why in plain words", async () => {
    setup({ status: "failed", dimensionKey: "market", runId: RESCORE_RUN, attempts: 2, note: "timeout" });
    const rows = await screen.findByRole("region", { name: "Re-scores" });
    expect(await within(rows).findByText("Failed")).toBeInTheDocument();
    expect(rows).toHaveTextContent("took too long");
  });

  it("no rows when no question has a re-score", async () => {
    setup(undefined);
    await screen.findByRole("heading", { name: "Wave 1 · research" });
    expect(screen.queryByRole("region", { name: "Re-scores" })).not.toBeInTheDocument();
  });

  it("a ?run= pointing at a re-score run falls back to the pipeline run", async () => {
    setup({ status: "running", dimensionKey: "market", runId: RESCORE_RUN, attempts: 1 }, `/ideas/${FIXTURE_IDEA_ID}/desk?run=${RESCORE_RUN}`);
    expect(await screen.findByRole("heading", { name: "Wave 1 · research" })).toBeInTheDocument();
    expect(await screen.findByText("Re-score: Market size")).toBeInTheDocument();
  });

  it("a running row turns to Done when the run ends, without a window focus, even if the question settles later", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let settled = false;
      const running: Rescore = { status: "running", dimensionKey: "market", runId: RESCORE_RUN, attempts: 1 };
      const done: Rescore = { ...running, status: "done", scoreBefore: 6, scoreAfter: 7, fromVersion: 1, toVersion: 2 };
      let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
      setup(running, undefined, {
        [`GET /v1/ideas/${FIXTURE_IDEA_ID}/questions`]: () => ({ ideaId: FIXTURE_IDEA_ID, questions: [q("q-1", settled ? done : running)] }),
        [`GET /v1/runs/${RESCORE_RUN}/events`]: () => new Response(new ReadableStream<Uint8Array>({ start: (c) => void (stream = c) }), { status: 200, headers: { "content-type": "text/event-stream" } }),
      });
      const rows = await screen.findByRole("region", { name: "Re-scores" });
      expect(await within(rows).findByText("Running")).toBeInTheDocument();
      await vi.waitFor(() => expect(stream).toBeDefined());
      const event = { runId: RESCORE_RUN, seq: 0, ts: "2026-01-01T00:00:00.000Z", type: "run.done", tokensIn: 1, tokensOut: 1, costUsd: 0 };
      await act(async () => stream!.enqueue(new TextEncoder().encode(`id: 0\nevent: run.done\ndata: ${JSON.stringify(event)}\n\n`)));
      settled = true; // the question settles a moment after the run ended
      await act(async () => void (await vi.advanceTimersByTimeAsync(RESCORE_POLL_MS)));
      expect(await within(rows).findByText("Done")).toBeInTheDocument();
      expect(within(rows).queryByText("Running")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});
