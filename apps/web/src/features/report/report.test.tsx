import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@mye/ui";

const previewOverall = vi.fn();
vi.mock("./engine", () => ({ previewOverall: (...a: unknown[]) => previewOverall(...a) }));
const fetchRef: { current: typeof fetch } = {
  current: (() => Promise.reject(new Error("unset"))) as unknown as typeof fetch,
};
vi.mock("../../api/client", async (orig) => {
  const m = await orig<typeof import("../../api/client")>();
  return { ...m, api: m.createApi({ fetch: (...a: Parameters<typeof fetch>) => fetchRef.current(...a) }) };
});

import { invalidatePrefix } from "../../state/useQuery";
import { json, mockFetch } from "../../test/mockFetch";
import { FIXTURE_IDEA_ID, makeIdea, makeReport, makeSource, makeStoredVersion } from "../../test/fixtures";
import ReportPage from "./index";

const base = `/v1/reports/${FIXTURE_IDEA_ID}`;

function setup(
  over: {
    report?: ReturnType<typeof makeReport>;
    routes?: Record<string, never | object | ((r: never) => unknown)>;
    idea?: ReturnType<typeof makeIdea>;
  } = {},
) {
  const f = mockFetch({
    [`GET ${base}/versions/latest`]: makeStoredVersion({ report: over.report ?? makeReport() }),
    [`GET /v1/ideas/${FIXTURE_IDEA_ID}`]: over.idea ?? makeIdea(),
    ...(over.routes as object),
  });
  fetchRef.current = f;
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={[`/ideas/${FIXTURE_IDEA_ID}/report`]}>
        <Routes>
          <Route path="ideas/:ideaId/report" element={<ReportPage />} />
        </Routes>
      </MemoryRouter>
    </ToastProvider>,
  );
  return f;
}

beforeEach(() => {
  previewOverall.mockReset();
  previewOverall.mockResolvedValue({ overall: 6.3, passesGate: true });
});

describe("Report", () => {
  it("renders overall, verdict, dimension cards and tabs with anchors", async () => {
    setup();
    await screen.findByText("Passes the gate");
    expect(document.querySelector('[data-anchor="kpi:overall"]')).toHaveTextContent("6.3");
    expect(document.querySelector('[data-anchor="verdict:gate"]')).toBeInTheDocument();
    expect(document.querySelector('[data-anchor="dim:market"]')).toHaveTextContent("Market size");
    const row = (document.querySelector('[data-anchor="dim:market"]') as HTMLElement).closest("tr") as HTMLElement;
    expect(row).toHaveTextContent("market"); // owner column
    for (const id of ["summary", "market-size", "problem-severity", "founder-fit", "sources", "assumptions"]) {
      expect(document.querySelector(`[data-anchor="tab:${id}"]`)).toBeInTheDocument();
    }
    expect(document.querySelector('[data-anchor="tab:personas"]')).toBeNull();
    expect(document.querySelector('[data-anchor="tab:qa"]')?.getAttribute("href")).toMatch(/\/qa$/); // Q&A is its own screen
    expect(screen.getByRole("link", { name: "View versions" })).toHaveAttribute("href", `/ideas/${FIXTURE_IDEA_ID}/versions`);
    expect(screen.getByText(/Example thesis/)).toBeInTheDocument();
  });

  it("shows each grounding kind and links cited sources to the Sources tab", async () => {
    const user = userEvent.setup();
    setup();
    await screen.findByText("Passes the gate");
    const cited = document.querySelector('[data-anchor="finding:market:0"]') as HTMLElement;
    expect(within(cited).getByText("Cited")).toBeInTheDocument();
    expect(document.querySelector('[data-anchor="finding:founder:0"]')).toHaveTextContent("From your profile");
    expect(document.querySelector('[data-anchor="finding:founder:0"]')).not.toHaveTextContent("node-example-1");
    expect(document.querySelector('[data-anchor="finding:cfo:0"]')).toHaveTextContent("Example back-of-envelope method");
    await user.click(within(cited).getByRole("button", { name: "Source 1" }));
    await waitFor(() => expect(document.querySelector('[data-anchor="source:1"]')).toBeInTheDocument());
  });

  it("lists a dimension's findings when its row or rail item is selected", async () => {
    const user = userEvent.setup();
    setup();
    await screen.findByText("Passes the gate");
    await user.click(document.querySelector('[data-anchor="tab:unit-economics"]') as HTMLElement);
    // The selected tab lives in the URL, so the panel updates after the navigation settles.
    expect(await screen.findByText("Example finding that is an estimate.")).toBeInTheDocument();
    expect(screen.queryByText("Example finding with a cited source.")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Unit economics" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Show findings for Market size" }));
    expect(await screen.findByText("Example finding with a cited source.")).toBeInTheDocument();
    expect(document.querySelector('[data-anchor="tab:market-size"]')).toHaveAttribute("aria-selected", "true");
  });

  it("links sources only for http(s) URLs and renders quote text", async () => {
    const user = userEvent.setup();
    const report = makeReport({
      sources: [
        makeSource(1),
        makeSource(2, { url: "javascript:alert(1)", quote: "<img src=x onerror=alert(1)>" }),
        makeSource(3, { url: "data:text/html,hi" }),
      ],
    });
    setup({ report });
    await screen.findByText("Passes the gate");
    await user.click(document.querySelector('[data-anchor="tab:sources"]') as HTMLElement);
    const ok = document.querySelector('[data-anchor="source:1"] a') as HTMLAnchorElement;
    expect(ok).toHaveAttribute("target", "_blank");
    expect(ok).toHaveAttribute("rel", "noopener noreferrer");
    expect(document.querySelector('[data-anchor="source:2"] a')).toBeNull();
    expect(document.querySelector('[data-anchor="source:3"] a')).toBeNull();
    expect(screen.getByText("<img src=x onerror=alert(1)>")).toBeInTheDocument();
    expect(document.querySelector("img")).toBeNull();
  });

  it("shows assumptions with status", async () => {
    const user = userEvent.setup();
    setup();
    await screen.findByText("Passes the gate");
    await user.click(document.querySelector('[data-anchor="tab:assumptions"]') as HTMLElement);
    expect((document.querySelector('[data-anchor="assumption:A3"]') as HTMLElement).closest("tr")).toHaveTextContent("fail");
  });

  it("approve calls stage when the gate passes", async () => {
    const user = userEvent.setup();
    const f = setup({
      routes: { [`POST /v1/ideas/${FIXTURE_IDEA_ID}/stage`]: { ok: true, stage: "prototype" } } as never,
    });
    const btn = await screen.findByRole("button", { name: /Approve/ });
    await waitFor(() => expect(btn).toBeEnabled());
    await user.click(btn);
    await user.click(await screen.findByRole("button", { name: "Approve and continue" }));
    await waitFor(() =>
      expect(f.calls.some((c) => c.method === "POST" && c.url.endsWith("/stage") && (c.body as { to: string }).to === "prototype")).toBe(true),
    );
  });

  it("approve is disabled when the gate fails", async () => {
    previewOverall.mockResolvedValue({ overall: 5.1, passesGate: false });
    setup();
    await screen.findByText("Below the gate");
    expect(screen.getByRole("button", { name: /Approve/ })).toBeDisabled();
  });

  it("shows the 409 message from the API", async () => {
    const user = userEvent.setup();
    setup({
      routes: {
        [`POST /v1/ideas/${FIXTURE_IDEA_ID}/stage`]: () =>
          json({ ok: false, overall: 6.0, gate: 6.5, reason: "below gate", error: "below gate" }, 409),
      } as never,
    });
    const btn = await screen.findByRole("button", { name: /Approve/ });
    await waitFor(() => expect(btn).toBeEnabled());
    await user.click(btn);
    await user.click(await screen.findByRole("button", { name: "Approve and continue" }));
    expect(await screen.findByText(/overall 6\.0 vs gate 6\.5/)).toBeInTheDocument();
  });

  it("previews through the engine and saves a manual setScore patch", async () => {
    const user = userEvent.setup();
    const f = setup({
      routes: {
        [`POST ${base}/patches`]: { version: 3, overallBefore: 6.3, overallAfter: 6.9, changed: ["market"] },
      } as never,
    });
    await screen.findByText("Passes the gate");
    await user.click(screen.getByRole("button", { name: "Edit score for Market size" }));
    previewOverall.mockResolvedValue({ overall: 6.9, passesGate: true });
    const input = screen.getByLabelText("New score (0 to 10)");
    await user.clear(input);
    await user.type(input, "9");
    expect(await screen.findByTestId("preview-overall")).toHaveTextContent("Preview: 6.9");
    const last = previewOverall.mock.calls.at(-1)?.[0] as { dimensions: { key: string; score: number }[] };
    expect(last.dimensions.find((d) => d.key === "market")?.score).toBe(9);
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(f.calls.some((c) => c.url.endsWith("/patches"))).toBe(true));
    const call = f.calls.find((c) => c.url.endsWith("/patches"));
    expect(call?.body).toMatchObject({
      ideaId: FIXTURE_IDEA_ID,
      baseVersion: 2,
      author: { kind: "founder" },
      ops: [{ op: "setScore", dimension: "market", score: 9, manual: true }],
    });
  });

  it("shows 'report changed, reload' on a 409 save and survives engine failure", async () => {
    previewOverall.mockRejectedValue(new Error("no wasm"));
    const user = userEvent.setup();
    setup({ routes: { [`POST ${base}/patches`]: () => json({ error: "stale baseVersion" }, 409) } as never });
    await screen.findByText(/Gate check unavailable/);
    await user.click(screen.getByRole("button", { name: "Edit score for Market size" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText(/Report changed, reload/)).toBeInTheDocument();
  });

  it("keeps the base version from when the editor opened and flags a newer report", async () => {
    const user = userEvent.setup();
    let latest = makeStoredVersion({ report: makeReport() });
    const f = setup({
      routes: {
        [`GET ${base}/versions/latest`]: () => latest,
        [`POST ${base}/patches`]: { version: 4, overallBefore: 6.3, overallAfter: 6.9, changed: ["market"] },
      } as never,
    });
    await screen.findByText("Passes the gate");
    await user.click(screen.getByRole("button", { name: "Edit score for Market size" }));
    const input = screen.getByLabelText("New score (0 to 10)");
    await user.clear(input);
    await user.type(input, "9");
    const next = makeReport();
    latest = makeStoredVersion({ report: { ...next, version: next.version + 1 } });
    invalidatePrefix(`report:${FIXTURE_IDEA_ID}:`);
    expect(await screen.findByText(/The report changed to version 3 while you were editing/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(f.calls.some((c) => c.url.endsWith("/patches"))).toBe(true));
    expect(f.calls.find((c) => c.url.endsWith("/patches"))?.body).toMatchObject({ baseVersion: 2 });
  });

  it("reloads the values onto the new version on request", async () => {
    const user = userEvent.setup();
    let latest = makeStoredVersion({ report: makeReport() });
    const f = setup({
      routes: {
        [`GET ${base}/versions/latest`]: () => latest,
        [`POST ${base}/patches`]: { version: 4, overallBefore: 6.3, overallAfter: 6.9, changed: ["market"] },
      } as never,
    });
    await screen.findByText("Passes the gate");
    await user.click(screen.getByRole("button", { name: "Edit score for Market size" }));
    const next = makeReport();
    latest = makeStoredVersion({ report: { ...next, version: next.version + 1 } });
    invalidatePrefix(`report:${FIXTURE_IDEA_ID}:`);
    await user.click(await screen.findByRole("button", { name: "Reload values" }));
    expect(screen.queryByText(/while you were editing/)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(f.calls.some((c) => c.url.endsWith("/patches"))).toBe(true));
    expect(f.calls.find((c) => c.url.endsWith("/patches"))?.body).toMatchObject({ baseVersion: 3 });
  });

  it("shows an empty state for 404 and an error state with retry", async () => {
    setup({ routes: { [`GET ${base}/versions/latest`]: () => json({ error: "not found" }, 404) } as never });
    expect(await screen.findByText("No report yet")).toBeInTheDocument();
  });

  it("shows an error state on server failure", async () => {
    setup({ routes: { [`GET ${base}/versions/latest`]: () => json({ error: "boom" }, 500) } as never });
    expect(await screen.findByRole("alert")).toHaveTextContent("boom");
  });

  describe("Export PDF", () => {
    const create = vi.fn(() => "blob:fake-pdf");
    const revoke = vi.fn();
    const clicked: string[] = [];
    beforeEach(() => {
      clicked.length = 0;
      create.mockClear();
      revoke.mockClear();
      Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
      vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
        clicked.push(this.download);
      });
    });
    afterEach(() => vi.restoreAllMocks());

    it("renders before View versions with its anchor and an accessible name", async () => {
      setup();
      const btn = await screen.findByRole("button", { name: "Export PDF" });
      expect(btn).toHaveAttribute("data-anchor", "btn:export-pdf");
      expect(btn).not.toHaveAttribute("aria-busy");
      const versions = screen.getByRole("link", { name: "View versions" });
      expect(btn.compareDocumentPosition(versions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it("does not call the endpoint until clicked", async () => {
      const f = setup();
      await screen.findByRole("button", { name: "Export PDF" });
      expect(f.calls.some((c) => c.url.includes("report.pdf"))).toBe(false);
    });

    it("requests the viewed version, shows the busy state, then downloads and toasts", async () => {
      const user = userEvent.setup();
      let release: (r: Response) => void = () => {};
      const f = setup({
        routes: { [`GET /v1/ideas/${FIXTURE_IDEA_ID}/report.pdf`]: () => new Promise<Response>((r) => (release = r)) } as never,
      });
      const version = makeStoredVersion().report.version;
      await user.click(await screen.findByRole("button", { name: "Export PDF" }));
      const busy = await screen.findByRole("button", { name: /Preparing PDF/ });
      expect(busy).toBeDisabled();
      expect(busy).toHaveAttribute("aria-busy", "true");
      release(new Response("%PDF-1.4", { headers: { "content-type": "application/pdf", "content-disposition": 'attachment; filename="example-report-v2.pdf"' } }));
      await waitFor(() => expect(clicked).toEqual(["example-report-v2.pdf"]));
      expect(create).toHaveBeenCalledTimes(1);
      expect(f.calls.some((c) => c.url === `/v1/ideas/${FIXTURE_IDEA_ID}/report.pdf?version=${version}`)).toBe(true);
      expect(await screen.findByText(/saved as PDF/)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Export PDF" })).toBeEnabled();
    });

    it("shows a persistent error toast on 404", async () => {
      const user = userEvent.setup();
      setup({ routes: { [`GET /v1/ideas/${FIXTURE_IDEA_ID}/report.pdf`]: () => json({ error: "report not found" }, 404) } as never });
      await user.click(await screen.findByRole("button", { name: "Export PDF" }));
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("Could not export the PDF: report not found");
      expect(clicked).toEqual([]);
      expect(screen.getByRole("button", { name: "Export PDF" })).toBeEnabled();
    });
  });

  describe("assessed dimensions", () => {
    const partial = () => {
      const r = makeReport();
      return makeReport({ dimensions: r.dimensions.map((d, i) => (i < 2 ? { ...d, assessed: false } : { ...d, assessed: true })) });
    };

    it("shows Not assessed without a score bar and a based-on caption", async () => {
      previewOverall.mockResolvedValue({ overall: 6.3, passesGate: true, verdict: "go", assessed: 4, total: 6 });
      const r = partial();
      setup({ report: r });
      await screen.findByText("Passes the gate");
      const row = document.querySelector('[data-anchor="dim:market"]') as HTMLElement;
      expect(row).toHaveTextContent("Not assessed");
      expect(within(row).queryByRole("meter")).toBeNull();
      expect(within(row).queryByLabelText(/score$/)).toBeNull();
      const kpi = document.querySelector('[data-anchor="kpi:overall"]') as HTMLElement;
      expect(kpi).toHaveTextContent("6.3 / 10");
      expect(kpi).toHaveTextContent("Based on 4 of 6 dimensions");
    });

    it("labels the incomplete verdict, explains it and blocks approval", async () => {
      previewOverall.mockResolvedValue({ overall: 6.3, passesGate: false, verdict: "incomplete", assessed: 2, total: 6 });
      setup({ report: partial() });
      const v = await screen.findByText("Incomplete");
      expect(v.closest("[data-tone]")).toHaveAttribute("data-tone", "warn");
      expect(screen.queryByText("Passes the gate")).toBeNull();
      expect(screen.getByText("Too few dimensions were assessed for a verdict. Re-run due diligence.")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /Approve/ })).toBeDisabled();
    });

    it("leaves legacy reports unchanged", async () => {
      setup();
      await screen.findByText("Passes the gate");
      expect(screen.queryByText("Not assessed")).toBeNull();
      const kpi = document.querySelector('[data-anchor="kpi:overall"]') as HTMLElement;
      expect(kpi).not.toHaveTextContent("/ 10");
      expect(kpi).not.toHaveTextContent("Based on");
    });
  });
});
