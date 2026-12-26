// Client-state behaviour across screens: drafts, URL state, per-idea reset, cross-screen invalidation, editor guard.
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Link, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@mye/ui";
import type { PrototypeSpec, StageState } from "@mye/contracts";
import { createApi } from "../api/client";
import { FIXTURE_IDEA_ID, makeDimensions, makeIdea, makeReport, makeVersions, makeReportDiff } from "../test/fixtures";
import { storedFor } from "../test/scoring";
import { json, mockFetch, type Handler } from "../test/mockFetch";
import { useQuery } from "../state/useQuery";
import { ImportTab } from "./profile/ImportTab";
import { ProfileScreen } from "./profile";

// The browser engine loader needs a real browser; the Node build of the same engine stands in for it.
vi.mock("../lib/engine", async () => {
  const { assess } = await import("@mye/engine");
  return { assessReport: async (r: Parameters<typeof assess>[0]) => assess(r) };
});

/** A report that scores 8 everywhere: a Go. */
const makeStoredVersion = (o: { report?: ReturnType<typeof makeReport> } = {}) => storedFor(o.report ?? makeReport({ dimensions: makeDimensions(Array(9).fill(8)) }));

import Workspace from "./workspace";
import ReportPage from "./report";
import VersionsPage from "./versions";
import QaPage from "./qa";
import Prototype from "./stages/Prototype";

afterEach(() => vi.unstubAllGlobals());

const IDEA = FIXTURE_IDEA_ID;

function Where() {
  const l = useLocation();
  return <p data-testid="where">{l.pathname + l.search}</p>;
}

/** Counts how often a key is fetched, mounted like another screen would. */
function Probe({ k, path }: { k: string; path: string }) {
  useQuery(k, (signal) => fetch(path, { signal }).then((r) => r.json()));
  return null;
}

function stub(routes: Record<string, Handler>) {
  const f = mockFetch(routes);
  vi.stubGlobal("fetch", f);
  return f;
}
const hits = (f: ReturnType<typeof mockFetch>, method: string, url: string) => f.calls.filter((c) => c.method === method && c.url.startsWith(url)).length;

describe("workspace", () => {
  const routes = (): Record<string, Handler> => ({
    "GET /v1/ideas": [],
    [`GET /v1/runs`]: [],
    "POST /v1/ideas": () => json(makeIdea({ id: "new-example", raw: "A fresh example idea text" }), 201),
    "POST /v1/runs": { runId: "run-9", ideaId: "new-example" },
    "GET /v1/runs/run-9/events": () => new Response(new ReadableStream({ start() {} }), { status: 200, headers: { "content-type": "text/event-stream" } }),
  });
  const ui = () => (
    <ToastProvider>
      <MemoryRouter>
        <Probe k="runs:new-example" path="/v1/runs?ideaId=new-example" />
        <Routes>
          <Route index element={<Workspace />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>
    </ToastProvider>
  );

  it("keeps the new-idea draft across a remount and clears it once the idea exists", async () => {
    const f = stub(routes());
    const first = render(ui());
    await userEvent.click((await screen.findAllByRole("button", { name: "New idea" }))[0] as HTMLElement);
    await userEvent.type(screen.getByLabelText("Your idea"), "A fresh example idea text");
    first.unmount();
    render(ui());
    await userEvent.click((await screen.findAllByRole("button", { name: "New idea" }))[0] as HTMLElement);
    expect(screen.getByLabelText("Your idea")).toHaveValue("A fresh example idea text");
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/ideas/new-example/brief"));
    expect(hits(f, "POST", "/v1/ideas")).toBe(1);
    expect(hits(f, "POST", "/v1/runs")).toBe(0); // the run starts only from the ready brief
    expect(sessionStorage.length).toBe(0);
  });
});

describe("report", () => {
  const routes = (over: Record<string, Handler> = {}): Record<string, Handler> => ({
    [`GET /v1/reports/${IDEA}/versions/latest`]: makeStoredVersion(),
    [`GET /v1/ideas/${IDEA}`]: makeIdea(),
    ...over,
  });
  const ui = (initial: string, extra?: React.ReactNode) => (
    <ToastProvider>
      <MemoryRouter initialEntries={[initial]}>
        {extra}
        <Where />
        <Routes>
          <Route path="ideas/:ideaId/report" element={<ReportPage />} />
        </Routes>
      </MemoryRouter>
    </ToastProvider>
  );

  it("restores the tab from ?tab= and writes it back, keeping other params", async () => {
    stub(routes());
    render(ui(`/ideas/${IDEA}/report?tab=assumptions&x=1`));
    await screen.findByText("Go");
    expect(screen.getByRole("tab", { name: "Assumptions" })).toHaveAttribute("aria-selected", "true");
    await userEvent.click(screen.getByRole("tab", { name: "Sources" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent(`?tab=sources&x=1`));
    expect(screen.getByRole("tab", { name: "Sources" })).toHaveAttribute("aria-selected", "true");
  });

  it("falls back to Summary for an unknown ?tab=", async () => {
    stub(routes());
    render(ui(`/ideas/${IDEA}/report?tab=nope`));
    await screen.findByText("Go");
    expect(screen.getByRole("tab", { name: "Summary" })).toHaveAttribute("aria-selected", "true");
  });

  it("Approve refreshes the stage state other screens read", async () => {
    const f = stub(routes({ [`POST /v1/ideas/${IDEA}/stage`]: { ok: true, stage: "prototype" }, [`GET /v1/ideas/${IDEA}/stage`]: { ideaId: IDEA, stage: "dd", gate: { passed: true, reasons: [] } } }));
    render(ui(`/ideas/${IDEA}/report`, <Probe k={`stages:${IDEA}:state`} path={`/v1/ideas/${IDEA}/stage`} />));
    const btn = await screen.findByRole("button", { name: /Approve/ });
    await waitFor(() => expect(btn).toBeEnabled());
    await waitFor(() => expect(hits(f, "GET", `/v1/ideas/${IDEA}/stage`)).toBe(1));
    await userEvent.click(btn);
    await userEvent.click(await screen.findByRole("button", { name: "Approve and continue" }));
    await waitFor(() => expect(hits(f, "GET", `/v1/ideas/${IDEA}/stage`)).toBe(2));
  });

  it("does not carry an unsaved score draft to another idea", async () => {
    const other = "other-idea";
    stub(
      routes({
        [`GET /v1/reports/${other}/versions/latest`]: makeStoredVersion(),
        [`GET /v1/ideas/${other}`]: makeIdea({ id: other }),
      }),
    );
    render(
      <ToastProvider>
        <MemoryRouter initialEntries={[`/ideas/${IDEA}/report`]}>
          <Link to={`/ideas/${other}/report`}>go other</Link>
          <Routes>
            <Route path="ideas/:ideaId/report" element={<ReportPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>,
    );
    await screen.findByText("Go");
    const edit = screen.getAllByRole("button", { name: /^Edit score for/ })[0]!;
    await userEvent.click(edit);
    expect(screen.getAllByRole("spinbutton")).toHaveLength(1);
    await userEvent.click(screen.getByRole("link", { name: "go other" }));
    await waitFor(() => expect(screen.queryByRole("spinbutton")).not.toBeInTheDocument());
    expect(screen.getAllByRole("button", { name: /^Edit score for/ }).length).toBeGreaterThan(0);
  });
});

describe("versions", () => {
  it("restores the compared pair from ?from=&to= and writes it on Show change", async () => {
    const f = stub({ [`GET /v1/reports/${IDEA}/versions`]: makeVersions(), [`GET /v1/reports/${IDEA}/diff`]: makeReportDiff() });
    render(
      <MemoryRouter initialEntries={[`/ideas/${IDEA}/versions?from=2&to=1`]}>
        <Where />
        <Routes>
          <Route path="ideas/:ideaId/versions" element={<VersionsPage />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByLabelText(/Changes from version/)).toBeInTheDocument();
    expect(screen.getByLabelText("Select version 1 to compare")).toBeChecked();
    expect(screen.getByLabelText("Select version 2 to compare")).toBeChecked();
    expect(f.calls.find((c) => c.url.includes("/diff"))?.url).toContain("from=2");
    await userEvent.click(screen.getByLabelText("Select version 2 to compare"));
    await userEvent.click(screen.getByLabelText("Select version 2 to compare"));
    await userEvent.click(screen.getByRole("button", { name: "Show change" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("?from=1&to=2"));
  });

  it("ignores a pair that is not in the version list", async () => {
    stub({ [`GET /v1/reports/${IDEA}/versions`]: makeVersions() });
    render(
      <MemoryRouter initialEntries={[`/ideas/${IDEA}/versions?from=7&to=9`]}>
        <Routes>
          <Route path="ideas/:ideaId/versions" element={<VersionsPage />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByLabelText("Select version 1 to compare");
    expect(screen.queryByLabelText(/Changes from version/)).toBeNull();
  });
});

describe("Q&A draft", () => {
  const q = { id: "q-1", ideaId: IDEA, by: "market", dimension: "market", question: "Example question?", why: "Why.", rubric: ["a", "b", "c", "d"], status: "open", createdAt: "2026-01-01T00:00:00.000Z" };
  const routes = (): Record<string, Handler> => ({
    "GET /v1/personas": [],
    [`GET /v1/ideas/${IDEA}/questions`]: { ideaId: IDEA, questions: [q] },
    [`POST /v1/ideas/${IDEA}/answers`]: { questionId: "q-1", verdict: { questionId: "q-1", checks: [], verdict: "accepted", summary: "ok" }, version: 3 },
  });
  const ui = (extra?: React.ReactNode) => (
    <MemoryRouter initialEntries={[`/ideas/${IDEA}/qa`]}>
      {extra}
      <Routes>
        <Route path="ideas/:ideaId/qa" element={<QaPage />} />
      </Routes>
    </MemoryRouter>
  );

  it("keeps the answer across a remount, clears it after a successful submit, and refreshes the report domain", async () => {
    const f = stub({ ...routes(), [`GET /v1/ideas/${IDEA}/stage`]: { ideaId: IDEA, stage: "dd", gate: { passed: true, reasons: [] } } });
    const first = render(ui());
    const box = await screen.findByRole("textbox");
    await userEvent.type(box, "My draft answer");
    first.unmount();
    render(ui(<Probe k={`stages:${IDEA}:state`} path={`/v1/ideas/${IDEA}/stage`} />));
    expect(await screen.findByRole("textbox")).toHaveValue("My draft answer");
    await waitFor(() => expect(hits(f, "GET", `/v1/ideas/${IDEA}/stage`)).toBe(1));
    await userEvent.click(screen.getByRole("button", { name: /submit|answer|send/i }));
    await waitFor(() => expect(hits(f, "POST", `/v1/ideas/${IDEA}/answers`)).toBe(1));
    await waitFor(() => expect(hits(f, "GET", `/v1/ideas/${IDEA}/stage`)).toBe(2)); // new report version: "newer report" warnings refresh
    expect(sessionStorage.length).toBe(0);
  });
});

describe("profile", () => {
  const api = () => createApi({ fetch: mockFetch({ "GET /v1/profile/facts": { facts: [], imports: [] }, "GET /v1/profile/documents": { documents: [] }, "GET /v1/profile/graph": { userId: "u", version: 1, nodes: [], edges: [] }, "GET /v1/ideas": [makeIdea({ id: "example-idea" })] }) });
  const ui = (url: string) => (
    <MemoryRouter initialEntries={[url]}>
      <ToastProvider>
        <Where />
        <ProfileScreen api={api()} />
      </ToastProvider>
    </MemoryRouter>
  );

  it("keeps the pasted import text across a tab switch and a remount", async () => {
    const first = render(ui("/profile?tab=import"));
    await userEvent.type(await screen.findByLabelText("Text to import"), "pasted notes");
    await userEvent.click(screen.getByRole("tab", { name: "Knowledge graph" }));
    await userEvent.click(screen.getByRole("tab", { name: "Import" }));
    expect(screen.getByLabelText("Text to import")).toHaveValue("pasted notes");
    first.unmount();
    render(ui("/profile?tab=import"));
    expect(await screen.findByLabelText("Text to import")).toHaveValue("pasted notes");
  });

  it("stores the tab, market and funding in the URL and restores them", async () => {
    render(ui("/profile?tab=coverage&market=US&funding=vc"));
    expect(await screen.findByRole("tab", { name: "Coverage plan" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByLabelText("Market")).toHaveValue("US");
    expect(screen.getByLabelText("Funding")).toHaveValue("vc");
    await userEvent.selectOptions(screen.getByLabelText("Market"), "UK");
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("tab=coverage"));
    expect(screen.getByTestId("where")).toHaveTextContent("market=UK");
    expect(screen.getByTestId("where")).toHaveTextContent("funding=vc");
  });

  it("never stores anything but the text and the label for the import draft", async () => {
    render(<MemoryRouter><ToastProvider><ImportTab api={api()} /></ToastProvider></MemoryRouter>);
    await userEvent.type(await screen.findByLabelText("Text to import"), "abc");
    const keys = Object.keys(sessionStorage);
    expect(keys.every((k) => k.startsWith("mye.v1.draft:profile-import:"))).toBe(true);
  });
});

describe("stage editor guard", () => {
  const spec = (version: number, summary: string): PrototypeSpec => ({
    ideaId: IDEA,
    version,
    summary,
    features: [{ id: "f1", title: "Feature", description: "d", priority: "must" }],
    screens: [{ id: "s1", name: "Screen", purpose: "p", elements: ["a"] }],
  });
  const state: StageState = { ideaId: IDEA, stage: "prototype", gate: { overall: 72, threshold: 65, passed: true, reasons: [] } };
  const ui = () => (
    <MemoryRouter initialEntries={[`/ideas/${IDEA}/prototype`]}>
      <Routes>
        <Route path="ideas/:ideaId/prototype" element={<Prototype />} />
      </Routes>
    </MemoryRouter>
  );

  it("saves directly when the artefact has not changed since the editor opened", async () => {
    const f = stub({ [`GET /v1/ideas/${IDEA}/stage`]: state, [`GET /v1/ideas/${IDEA}/prototype`]: spec(2, "Original"), [`PUT /v1/ideas/${IDEA}/prototype`]: spec(3, "Edited") });
    render(ui());
    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    await userEvent.click(screen.getByRole("button", { name: "Save prototype" }));
    await waitFor(() => expect(hits(f, "PUT", `/v1/ideas/${IDEA}/prototype`)).toBe(1));
    expect(screen.queryByText(/changed on the server/)).toBeNull();
  });

  it("refetches before save, warns when it changed, and only overwrites after a second explicit click", async () => {
    let server = spec(2, "Original");
    const f = stub({ [`GET /v1/ideas/${IDEA}/stage`]: state, [`GET /v1/ideas/${IDEA}/prototype`]: () => server, [`PUT /v1/ideas/${IDEA}/prototype`]: () => spec(5, "Mine") });
    render(ui());
    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const form = screen.getByRole("form", { name: "Edit prototype" });
    await userEvent.clear(within(form).getByLabelText("Summary"));
    await userEvent.type(within(form).getByLabelText("Summary"), "My edit");
    server = spec(4, "Regenerated elsewhere"); // another tab regenerated
    await userEvent.click(within(form).getByRole("button", { name: "Save prototype" }));
    expect(await screen.findByText(/changed on the server since you opened the editor \(version 2, now 4\)/)).toBeInTheDocument();
    expect(hits(f, "PUT", `/v1/ideas/${IDEA}/prototype`)).toBe(0);
    expect(within(form).getByLabelText("Summary")).toHaveValue("My edit"); // the draft is kept
    await userEvent.click(within(form).getByRole("button", { name: "Overwrite and save prototype" }));
    await waitFor(() => expect(hits(f, "PUT", `/v1/ideas/${IDEA}/prototype`)).toBe(1));
    expect(f.calls.find((c) => c.method === "PUT")?.body).toMatchObject({ summary: "My edit" });
  });

  it("Discard and reload leaves the editor", async () => {
    let server = spec(2, "Original");
    stub({ [`GET /v1/ideas/${IDEA}/stage`]: state, [`GET /v1/ideas/${IDEA}/prototype`]: () => server });
    render(ui());
    await userEvent.click(await screen.findByRole("button", { name: "Edit" }));
    server = spec(3, "Newer");
    await userEvent.click(screen.getByRole("button", { name: "Save prototype" }));
    await userEvent.click(await screen.findByRole("button", { name: "Discard my edits and reload" }));
    expect(screen.queryByRole("form", { name: "Edit prototype" })).toBeNull();
    expect(await screen.findByText("Version 3")).toBeInTheDocument();
  });
});
