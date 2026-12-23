import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@mye/ui";
import * as client from "../../api/client";
import { clearQueryCache } from "../../state/useQuery";
import { FIXTURE_RUN_ID, makeIdea, makeRunStatus } from "../../test/fixtures";
import { json, mockFetch, type Handler } from "../../test/mockFetch";
import Workspace from "./index";

function Where() {
  const l = useLocation();
  return <p data-testid="where">{l.pathname + l.search}</p>;
}

function setup(routes: Record<string, Handler>) {
  const f = mockFetch(routes);
  const real = client.createApi({ fetch: f });
  vi.spyOn(client, "api", "get").mockReturnValue(real);
  render(
    <ToastProvider>
      <MemoryRouter>
        <Routes>
          <Route index element={<Workspace />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>
    </ToastProvider>,
  );
  return f;
}

async function openForm() {
  await screen.findByRole("heading", { name: "Workspace" });
  await userEvent.click(document.querySelector('[data-anchor="btn:new-idea"]') as HTMLElement);
}

afterEach(() => {
  clearQueryCache();
  vi.restoreAllMocks();
});

describe("Workspace", () => {
  it("lists ideas newest first with stage and version", async () => {
    setup({
      "GET /v1/ideas": [
        makeIdea({ id: "idea-old", raw: "Older example idea text", createdAt: "2026-01-01T00:00:00.000Z" }),
        makeIdea({ id: "idea-new", raw: "Newer example idea text", createdAt: "2026-02-01T00:00:00.000Z", currentVersion: 0 }),
      ],
    });
    await screen.findByRole("button", { name: "Newer example idea text" });
    const rows = within(screen.getByRole("region", { name: "Ideas" })).getAllByRole("row").slice(1);
    expect(rows[0]).toHaveTextContent("Newer example idea text");
    expect(rows[0]).toHaveTextContent("no report");
    expect(rows[1]).toHaveTextContent("v2");
    expect(rows[1]).toHaveTextContent("Due diligence");
  });

  it("opens the report, or the desk when a run is active", async () => {
    setup({
      "GET /v1/ideas": [makeIdea()],
      "GET /v1/runs": [makeRunStatus({ state: "running" })],
    });
    await userEvent.click(await screen.findByRole("button", { name: /^Example idea/ }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent(`/desk?run=${FIXTURE_RUN_ID}`));
  });

  it("opens the report when no run is active", async () => {
    setup({ "GET /v1/ideas": [makeIdea()], "GET /v1/runs": [makeRunStatus()] });
    await userEvent.click(await screen.findByRole("button", { name: /^Example idea/ }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/report"));
  });

  it("double click opens once: one runs.list call and one navigation", async () => {
    const f = setup({ "GET /v1/ideas": [makeIdea()], "GET /v1/runs": [makeRunStatus()] });
    const btn = await screen.findByRole("button", { name: /^Example idea/ });
    await waitFor(() => expect(f.calls.filter((c) => c.method === "GET" && c.url.startsWith("/v1/runs")).length).toBeGreaterThan(0));
    const before = f.calls.filter((c) => c.method === "GET" && c.url.startsWith("/v1/runs")).length;
    await userEvent.dblClick(btn);
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/report"));
    expect(f.calls.filter((c) => c.method === "GET" && c.url.startsWith("/v1/runs"))).toHaveLength(before + 1);
  });

  it("moves focus to the idea textarea when the form opens", async () => {
    setup({ "GET /v1/ideas": [] });
    await openForm();
    expect(screen.getByLabelText("Your idea")).toHaveFocus();
  });

  it("shows an empty state with a New idea action", async () => {
    setup({ "GET /v1/ideas": [] });
    expect(await screen.findByText("No ideas yet")).toBeInTheDocument();
    const buttons = screen.getAllByRole("button", { name: "New idea" });
    expect(buttons).toHaveLength(2);
    await userEvent.click(buttons[1] as HTMLElement);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("shows the latest run status and a relative time", async () => {
    setup({ "GET /v1/ideas": [makeIdea()], "GET /v1/runs": [makeRunStatus({ state: "error" })] });
    expect(await screen.findByText("Failed")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Ideas" }).querySelector("time")).not.toBeNull();
  });

  it("shows a load error with details", async () => {
    setup({ "GET /v1/ideas": () => json({ error: "boom", messages: ["detail one"] }, 500) });
    expect(await screen.findByText("Could not load ideas")).toBeInTheDocument();
    expect(screen.getByText("detail one")).toBeInTheDocument();
  });

  it("validates the idea text client-side", async () => {
    const f = setup({ "GET /v1/ideas": [] });
    await openForm();
    await userEvent.type(screen.getByLabelText("Your idea"), "short");
    await userEvent.click(screen.getByRole("button", { name: "Start due diligence" }));
    expect(screen.getByRole("alert")).toHaveTextContent(/at least 10 characters/);
    expect(f.calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("creates an idea and starts a run with the chosen scenario", async () => {
    const f = setup({
      "GET /v1/ideas": [],
      "POST /v1/ideas": () => json(makeIdea({ id: "new-example", raw: "A fresh example idea text" }), 201),
      "POST /v1/runs": { runId: "run-9", ideaId: "new-example" },
    });
    await openForm();
    await userEvent.type(screen.getByLabelText("Your idea"), "A fresh example idea text");
    await userEvent.click(screen.getByRole("button", { name: "Other" }));
    await userEvent.selectOptions(screen.getByLabelText("Country"), "NL");
    expect(screen.getByText("Launching in Netherlands.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Angel" }));
    expect(screen.getByRole("button", { name: "Angel" })).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(screen.getByRole("button", { name: "Start due diligence" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/ideas/new-example/desk?run=run-9"));
    const start = f.calls.find((c) => c.method === "POST" && c.url === "/v1/runs");
    expect(start?.body).toEqual({ ideaId: "new-example", raw: "A fresh example idea text", scenario: { market: "NL", funding: "angel" } });
  });

  it("offers every country under Other and requires a choice", async () => {
    const f = setup({ "GET /v1/ideas": [] });
    await openForm();
    await userEvent.type(screen.getByLabelText("Your idea"), "A fresh example idea text");
    await userEvent.click(screen.getByRole("button", { name: "Other" }));
    const select = screen.getByLabelText("Country");
    expect(select.querySelectorAll("option").length).toBeGreaterThan(240);
    expect(screen.getByRole("option", { name: "Poland (PL)" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Start due diligence" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Choose a launch market country.");
    expect(f.calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("shows API errors and does not re-create the idea on retry", async () => {
    let attempts = 0;
    const f = setup({
      "GET /v1/ideas": [],
      "POST /v1/ideas": () => json(makeIdea({ id: "new-example", raw: "A fresh example idea text" }), 201),
      "POST /v1/runs": () => (++attempts === 1 ? json({ error: "run rejected", messages: ["no provider configured"] }, 400) : { runId: "run-2", ideaId: "new-example" }),
    });
    await openForm();
    await userEvent.type(screen.getByLabelText("Your idea"), "A fresh example idea text");
    await userEvent.click(screen.getByRole("button", { name: "Start due diligence" }));
    expect((await screen.findAllByText("no provider configured")).length).toBeGreaterThan(0);
    await userEvent.click(screen.getByRole("button", { name: "Start due diligence" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("run=run-2"));
    expect(f.calls.filter((c) => c.method === "POST" && c.url === "/v1/ideas")).toHaveLength(1);
  });

  describe("digested title and summary", () => {
    const TITLED = { title: "Studio time marketplace", summary: "Rent spare studio time to hobby musicians.", raw: "a markt place 4 studio tiem\nsecond line" };

    function setupPanel(idea: Partial<client.Idea>, routes: Record<string, Handler> = {}) {
      const f = mockFetch({ "GET /v1/ideas": [makeIdea(idea)], "GET /v1/runs": [], ...routes });
      vi.spyOn(client, "api", "get").mockReturnValue(client.createApi({ fetch: f }));
      render(
        <ToastProvider>
          <MemoryRouter initialEntries={[`/?idea=${makeIdea().id}`]}>
            <Routes>
              <Route index element={<Workspace />} />
            </Routes>
          </MemoryRouter>
        </ToastProvider>,
      );
      return f;
    }

    it("lists the title, and shows title, summary and the exact original text in the panel", async () => {
      setupPanel(TITLED);
      const panel = await screen.findByRole("region", { name: "Selected idea" });
      expect(within(panel).getByRole("heading", { name: "Studio time marketplace" })).toBeInTheDocument();
      expect(within(panel).getByText("Rent spare studio time to hobby musicians.")).toBeInTheDocument();
      const details = panel.querySelector("details") as HTMLDetailsElement;
      expect(details.open).toBe(false);
      expect(within(panel).getByText("Original text")).toBeInTheDocument();
      expect(details.querySelector("p")?.textContent).toBe(TITLED.raw);
      expect(within(panel).queryByRole("button", { name: "Tidy up title" })).toBeNull();
      expect(screen.getByRole("button", { name: "Studio time marketplace" })).toBeInTheDocument();
    });

    it("validates the edit form, then PATCHes and refreshes the list", async () => {
      let patched = false;
      const f = setupPanel(TITLED, {
        "PATCH /v1/ideas/example-tool-library": ({ body }) => {
          patched = true;
          return makeIdea({ ...TITLED, ...(body as object) });
        },
        "GET /v1/ideas": () => [makeIdea({ ...TITLED, ...(patched ? { title: "Better name" } : {}) })],
      });
      await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
      const title = screen.getByLabelText("Title");
      await userEvent.clear(title);
      await userEvent.type(title, "ab");
      await userEvent.clear(screen.getByLabelText("Summary"));
      await userEvent.type(screen.getByLabelText("Summary"), "too short");
      await userEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(screen.getByText("Use 3 to 80 characters for the title.")).toBeInTheDocument();
      expect(screen.getByText("Use 10 to 280 characters for the summary.")).toBeInTheDocument();
      expect(f.calls.some((c) => c.method === "PATCH")).toBe(false);
      await userEvent.clear(title);
      await userEvent.type(title, "Better name");
      await userEvent.type(screen.getByLabelText("Summary"), " and more words");
      await userEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(await screen.findByText("Idea updated.")).toBeInTheDocument();
      expect(f.calls.find((c) => c.method === "PATCH")?.body).toEqual({ title: "Better name", summary: "too short and more words" });
      expect(await screen.findByRole("heading", { name: "Better name" })).toBeInTheDocument();
      expect(screen.queryByLabelText("Title")).toBeNull();
    });

    it("keeps the form open and shows a persistent error when saving fails; Cancel closes it", async () => {
      setupPanel(TITLED, { "PATCH /v1/ideas/example-tool-library": () => json({ error: "title rejected" }, 400) });
      await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
      await userEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(await screen.findByText("title rejected")).toBeInTheDocument();
      expect(screen.getByLabelText("Title")).toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(screen.queryByLabelText("Title")).toBeNull();
    });

    it("offers Tidy up title for an idea without a title and shows success", async () => {
      let done = false;
      const f = setupPanel({}, {
        "POST /v1/ideas/example-tool-library/digest": () => {
          done = true;
          return makeIdea(TITLED);
        },
        "GET /v1/ideas": () => [makeIdea(done ? TITLED : {})],
      });
      const btn = await screen.findByRole("button", { name: "Tidy up title" });
      await userEvent.click(btn);
      expect(await screen.findByText("Title and summary updated.")).toBeInTheDocument();
      expect(f.calls.filter((c) => c.method === "POST" && c.url.endsWith("/digest"))).toHaveLength(1);
      expect(await screen.findByRole("heading", { name: "Studio time marketplace" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Tidy up title" })).toBeNull();
    });

    it("shows Tidying… while busy", async () => {
      let release: (() => void) | undefined;
      setupPanel({}, { "POST /v1/ideas/example-tool-library/digest": () => new Promise<Response>((r) => (release = () => r(json(makeIdea(TITLED))))) as unknown as object });
      await userEvent.click(await screen.findByRole("button", { name: "Tidy up title" }));
      const busy = await screen.findByRole("button", { name: /Tidying/ });
      expect(busy).toHaveAttribute("aria-busy", "true");
      expect(busy).toBeDisabled();
      release?.();
    });

    it.each([
      [429, "Daily token budget reached. Raise it in Settings → Budget and limits."],
      [503, "No model provider is set up. Add one in Settings."],
      [502, "Could not tidy up the title. Try again in a moment."],
    ])("maps a %i digest failure to a message", async (status, message) => {
      setupPanel({}, { "POST /v1/ideas/example-tool-library/digest": () => json({ error: "nope" }, status) });
      await userEvent.click(await screen.findByRole("button", { name: "Tidy up title" }));
      expect(await screen.findByText(message)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Tidy up title" })).not.toBeDisabled();
    });

    it("shows a busy label on the create button while the digest runs", async () => {
      let release: (() => void) | undefined;
      setup({
        "GET /v1/ideas": [],
        "POST /v1/ideas": () => new Promise<Response>((r) => (release = () => r(json(makeIdea({ id: "new-example", ...TITLED }), 201)))) as unknown as object,
        "POST /v1/runs": { runId: "run-9", ideaId: "new-example" },
      });
      await openForm();
      await userEvent.type(screen.getByLabelText("Your idea"), "A fresh example idea text");
      await userEvent.click(screen.getByRole("button", { name: "Start due diligence" }));
      const busy = await screen.findByRole("button", { name: /Reading your idea/ });
      expect(busy).toHaveAttribute("aria-busy", "true");
      release?.();
      await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/ideas/new-example/desk"));
    });
  });
});
