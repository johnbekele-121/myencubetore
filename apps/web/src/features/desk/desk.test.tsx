import { render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import type { RunEvent } from "@mye/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FIXTURE_IDEA_ID, FIXTURE_RUN_ID, makePersonaCards, makeRunEvents, makeRunStatus } from "../../test/fixtures";
import { mockFetch, sseResponse } from "../../test/mockFetch";
import { useQuery } from "../../state/useQuery";
import Desk from "./index";

afterEach(() => vi.unstubAllGlobals());

const eventsPath = `GET /v1/runs/${FIXTURE_RUN_ID}/events`;

/** SSE that delivers `events` and then stays open (a run still in progress). */
function openSse(events: RunEvent[]): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const e of events) c.enqueue(enc.encode(`id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`));
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function setup(routes: Record<string, unknown>, url = `/ideas/${FIXTURE_IDEA_ID}/desk?run=${FIXTURE_RUN_ID}`) {
  const f = mockFetch({ "GET /v1/personas": makePersonaCards(), ...(routes as object) });
  vi.stubGlobal("fetch", f);
  render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/ideas/:ideaId/desk" element={<Desk />} />
        <Route path="*" element={<p>elsewhere</p>} />
      </Routes>
    </MemoryRouter>,
  );
  return f;
}

function IdeasProbe() {
  useQuery("ideas", () => fetch("/v1/ideas").then((r) => r.json() as Promise<unknown>));
  return null;
}

const card = (id: string) => document.querySelector(`[data-anchor="persona:${id}"]`) as HTMLElement;

describe("desk", () => {
  it("shows personas by wave with statuses, tool calls, streamed text and totals", async () => {
    setup({ [eventsPath]: () => sseResponse(makeRunEvents()) });
    expect(await screen.findByRole("heading", { name: "Wave 1 · research" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Wave 0 · intake" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Wave 4 · verdict" })).toBeInTheDocument();
    await waitFor(() => expect(within(card("market")).getByText("Done")).toBeInTheDocument());
    expect(within(card("compliance")).getByText("Done")).toBeInTheDocument();
    expect(within(card("intake")).getByText("Not in run")).toBeInTheDocument();
  });

  it("shows announced personas as queued, then running", async () => {
    setup({ [eventsPath]: () => openSse(makeRunEvents().slice(0, 2)) });
    await waitFor(() => expect(within(card("market")).getByText("Running")).toBeInTheDocument());
    expect(within(card("compliance")).getByText("Queued")).toBeInTheDocument();
  });

  it("expands a persona to show tool calls and text", async () => {
    setup({ [eventsPath]: () => sseResponse(makeRunEvents()) });
    await waitFor(() => expect(within(card("market")).getByText("Done")).toBeInTheDocument());
    await userEvent.click(within(card("market")).getByRole("button", { name: /Market Analyst/ }));
    const panel = screen.getByRole("region", { name: "Market Analyst live output" });
    expect(within(panel).getByText("web_search")).toBeInTheDocument();
    expect(within(panel).getByText("example query")).toBeInTheDocument();
    expect(within(panel).getByText("ok")).toBeInTheDocument();
    expect(within(panel).getByText("Example streamed text.")).toBeInTheDocument();
  });

  it("shows a failed persona's error and the failed list", async () => {
    setup({ [eventsPath]: () => sseResponse(makeRunEvents(FIXTURE_RUN_ID, { fail: true })) });
    expect(await screen.findByText("example failure")).toBeInTheDocument();
    expect(within(card("compliance")).getByText("Failed")).toBeInTheDocument();
    expect(screen.getByText(/Failed personas: Compliance Counsel/)).toBeInTheDocument();
  });

  it("shows totals and a report link when done", async () => {
    setup({ [eventsPath]: () => sseResponse(makeRunEvents()) });
    expect(await screen.findByText("1,200")).toBeInTheDocument();
    expect(screen.getByText("$0.0200")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "View report" })).toHaveAttribute("href", `/ideas/${FIXTURE_IDEA_ID}/report`);
    expect(screen.queryByRole("button", { name: /Cancel/ })).not.toBeInTheDocument();
  });

  it("collapsed persona header has no dangling aria-controls", async () => {
    setup({ [eventsPath]: () => sseResponse(makeRunEvents()) });
    await waitFor(() => expect(within(card("market")).getByText("Done")).toBeInTheDocument());
    const btn = within(card("market")).getByRole("button", { name: /Market Analyst/ });
    expect(btn).not.toHaveAttribute("aria-controls");
    await userEvent.click(btn);
    expect(document.getElementById(btn.getAttribute("aria-controls")!)).not.toBeNull();
    await userEvent.click(btn);
    expect(btn).not.toHaveAttribute("aria-controls");
  });

  it("invalidates shared caches when the run finishes", async () => {
    const f = mockFetch({
      "GET /v1/personas": makePersonaCards(),
      "GET /v1/ideas": [],
      [eventsPath]: () => sseResponse(makeRunEvents()),
    });
    vi.stubGlobal("fetch", f);
    render(
      <MemoryRouter initialEntries={[`/ideas/${FIXTURE_IDEA_ID}/desk?run=${FIXTURE_RUN_ID}`]}>
        <IdeasProbe />
        <Routes>
          <Route path="/ideas/:ideaId/desk" element={<Desk />} />
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(f.calls.filter((c) => c.url === "/v1/ideas").length).toBeGreaterThanOrEqual(2));
  });

  it("shows cost unknown when costKnown is false", async () => {
    const evs = makeRunEvents().map((e) => (e.type === "run.done" ? ({ ...e, costKnown: false } as RunEvent) : e));
    setup({ [eventsPath]: () => sseResponse(evs) });
    expect(await screen.findByText("no price set")).toBeInTheDocument();
  });

  it("trims notice appears when text was truncated", async () => {
    const big = "x".repeat(9000);
    const evs = makeRunEvents().map((e) => (e.type === "text.delta" && e.seq === 4 ? ({ ...e, text: big } as RunEvent) : e));
    setup({ [eventsPath]: () => sseResponse(evs) });
    await waitFor(() => expect(within(card("market")).getByText("Done")).toBeInTheDocument());
    await userEvent.click(within(card("market")).getByRole("button", { name: /Market Analyst/ }));
    expect(screen.getByText("earlier output trimmed")).toBeInTheDocument();
  });

  it("cancel calls the API while running", async () => {
    const f = setup({
      [eventsPath]: () => openSse(makeRunEvents().slice(0, 5)),
      [`POST /v1/runs/${FIXTURE_RUN_ID}/cancel`]: {},
    });
    await userEvent.click(await screen.findByRole("button", { name: "Cancel run" }));
    await userEvent.click(await screen.findByRole("button", { name: "Stop the run" }));
    await waitFor(() => expect(f.calls.some((c) => c.method === "POST" && c.url === `/v1/runs/${FIXTURE_RUN_ID}/cancel`)).toBe(true));
    // running persona expands by default and streams text
    expect(await screen.findByRole("region", { name: "Market Analyst output" })).toHaveTextContent(/Example streamed/);
  });

  it("uses the newest run when ?run is absent", async () => {
    const older = makeRunStatus({ runId: "run-old", startedAt: "2025-01-01T00:00:00.000Z" });
    const newer = makeRunStatus();
    setup({ "GET /v1/runs": [older, newer], [eventsPath]: () => sseResponse(makeRunEvents()) }, `/ideas/${FIXTURE_IDEA_ID}/desk`);
    expect(await screen.findByText("Done", { selector: "header span" })).toBeInTheDocument();
  });

  it("shows an empty state linking to the workspace when there is no run", async () => {
    setup({ "GET /v1/runs": [] }, `/ideas/${FIXTURE_IDEA_ID}/desk`);
    expect(await screen.findByText("No run yet")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Go to Workspace" })).toHaveAttribute("href", "/");
  });
});
