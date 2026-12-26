import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

const fetchRef: { current: typeof fetch } = { current: (() => Promise.reject(new Error("unset"))) as unknown as typeof fetch };
vi.mock("../../api/client", async (orig) => {
  const m = await orig<typeof import("../../api/client")>();
  return { ...m, api: m.createApi({ fetch: (...a: Parameters<typeof fetch>) => fetchRef.current(...a) }) };
});

import { invalidate } from "../../state/useQuery";
import { json, mockFetch } from "../../test/mockFetch";
import { FIXTURE_IDEA_ID, makeReportDiff, makeSource, makeVersions } from "../../test/fixtures";
import VersionsPage from "./index";

const base = `/v1/reports/${FIXTURE_IDEA_ID}`;
function setup(routes: Record<string, object | (() => Response)>) {
  const f = mockFetch(routes);
  fetchRef.current = f;
  render(
    <MemoryRouter initialEntries={[`/ideas/${FIXTURE_IDEA_ID}/versions`]}>
      <Routes>
        <Route path="ideas/:ideaId/versions" element={<VersionsPage />} />
      </Routes>
    </MemoryRouter>,
  );
  return f;
}

describe("Versions", () => {
  it("lists versions in a table with author, summary and overall, and shows the diff", async () => {
    const user = userEvent.setup();
    const f = setup({
      [`GET ${base}/versions`]: makeVersions(),
      [`GET ${base}/diff`]: makeReportDiff({ thesisChanged: true, sourcesAdded: [makeSource(7)], findingsRemoved: [{ id: "finding:cfo:0", persona: "cfo", text: "Removed example finding.", grounding: { kind: "estimate", method: "m" } }] }),
    });
    const table = await screen.findByRole("region", { name: "Versions" });
    expect(table).toHaveTextContent("You");
    expect(table).toHaveTextContent("System");
    expect(table).toHaveTextContent("6.3");
    expect(table).toHaveTextContent("6.1");
    expect(table).not.toHaveTextContent("founder:local");
    expect(screen.getByRole("heading", { level: 1, name: "Versions" })).toBeInTheDocument();
    await user.click(document.querySelector('[data-anchor="btn:show-change"]') as HTMLElement);
    expect(await screen.findByText("Scores changed (1)")).toBeInTheDocument();
    expect(screen.getByText("Regulatory risk")).toBeInTheDocument();
    expect(screen.getByText("Removed")).toBeInTheDocument();
    expect(screen.getByText("Removed example finding.")).toBeInTheDocument();
    expect(screen.getByText(/Thesis changed/)).toBeInTheDocument();
    expect(screen.getByText("Example source 7")).toBeInTheDocument();
    const call = f.calls.find((c) => c.url.includes("/diff"));
    expect(call?.url).toContain("from=1");
    expect(call?.url).toContain("to=2");
  });

  it("compares the two rows that are ticked", async () => {
    const user = userEvent.setup();
    const v = makeVersions();
    const three = [...v, { ...(v[1] as (typeof v)[number]), version: 3 }];
    const f = setup({ [`GET ${base}/versions`]: three, [`GET ${base}/diff`]: makeReportDiff({ from: 1, to: 3 }) });
    await screen.findByRole("region", { name: "Versions" });
    await user.click(screen.getByLabelText("Select version 2 to compare")); // untick 2
    await user.click(screen.getByLabelText("Select version 1 to compare"));
    await user.click(screen.getByRole("button", { name: "Show change" }));
    await screen.findByLabelText(/Changes from version/);
    const call = f.calls.find((c) => c.url.includes("/diff"));
    expect(call?.url).toContain("from=1");
    expect(call?.url).toContain("to=3");
  });

  it("disables compare unless two versions are ticked", async () => {
    const user = userEvent.setup();
    setup({ [`GET ${base}/versions`]: makeVersions() });
    await screen.findByRole("region", { name: "Versions" });
    await user.click(screen.getByLabelText("Select version 1 to compare"));
    expect(screen.getByRole("button", { name: "Show change" })).toBeDisabled();
  });

  it("shows empty and error states", async () => {
    setup({ [`GET ${base}/versions`]: [] });
    expect(await screen.findByText("No versions yet")).toBeInTheDocument();
  });

  it("shows an error state", async () => {
    setup({ [`GET ${base}/versions`]: () => json({ error: "boom" }, 500) });
    expect(await screen.findByRole("alert")).toHaveTextContent("boom");
  });

  it("shows a diff error", async () => {
    const user = userEvent.setup();
    setup({ [`GET ${base}/versions`]: makeVersions(), [`GET ${base}/diff`]: () => json({ error: "bad diff" }, 400) });
    await user.click(await screen.findByRole("button", { name: "Show change" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("bad diff");
  });

  it("selects the new latest vs previous when the list refetches, and clears the asked diff", async () => {
    const user = userEvent.setup();
    const v = makeVersions();
    const list = [...v];
    const last = v[v.length - 1] as (typeof v)[number];
    setup({ [`GET ${base}/versions`]: () => json(list), [`GET ${base}/diff`]: makeReportDiff() });
    await user.click(await screen.findByRole("button", { name: "Show change" }));
    expect(await screen.findByLabelText(/Changes from version/)).toBeInTheDocument();
    list.push({ ...last, version: last.version + 1 });
    await act(async () => invalidate(`report:${FIXTURE_IDEA_ID}:versions`));
    await screen.findByLabelText(`Select version ${last.version + 1} to compare`);
    expect(screen.getByLabelText(`Select version ${last.version + 1} to compare`)).toBeChecked();
    expect(screen.getByLabelText(`Select version ${last.version} to compare`)).toBeChecked();
    expect(screen.getByLabelText("Select version 1 to compare")).not.toBeChecked();
    expect(screen.queryByLabelText(/Changes from version/)).toBeNull();
  });
});

describe("Versions as cards on a phone", () => {
  it("labels each cell for the stacked layout and keeps the data once", async () => {
    setup({ [`GET ${base}/versions`]: makeVersions() });
    const table = await screen.findByRole("table");
    expect(table).toHaveAttribute("data-stack", "true");
    expect(screen.getAllByText("Example reason: marked an assumption as passed")).toHaveLength(1);
    expect(table.querySelector('td[data-label="What changed"]')).not.toBeNull();
    expect(screen.getByLabelText("Select version 2 to compare")).toBeChecked();
  });

  it("shows the verdict and the confidence of each version, in words", async () => {
    setup({ [`GET ${base}/versions`]: makeVersions() });
    const table = await screen.findByRole("region", { name: "Versions" });
    const rows = within(table).getAllByRole("row").slice(1);
    // newest first
    expect(rows[0]).toHaveTextContent("Conditional");
    expect(rows[0]).toHaveTextContent("Medium");
    expect(rows[0]?.querySelector("[data-tone]")).toHaveAttribute("data-tone", "warn");
    expect(rows[1]).toHaveTextContent("Needs evidence");
    expect(rows[1]).toHaveTextContent("Low");
    expect(within(table).getByRole("columnheader", { name: "Verdict" })).toBeInTheDocument();
    expect(within(table).getByRole("columnheader", { name: "Confidence" })).toBeInTheDocument();
  });

  it("covers every verdict and says 'Not recorded' for a version stored without one", async () => {
    const v = makeVersions();
    const first = v[0] as (typeof v)[number];
    const { verdict: _v, confidence: _c, ...bare } = first;
    const all = (["go", "no-go", "incomplete"] as const).map((verdict, i) => ({ ...first, version: i + 3, verdict, confidence: "high" as const }));
    setup({ [`GET ${base}/versions`]: [bare, ...all] });
    const table = await screen.findByRole("region", { name: "Versions" });
    for (const label of ["Go", "No-go", "Incomplete"]) expect(within(table).getByText(label)).toBeInTheDocument();
    expect(within(table).getByText("Not recorded")).toBeInTheDocument();
    expect(within(table).getByText("No-go").closest("[data-tone]")).toHaveAttribute("data-tone", "crit");
    expect(within(table).getByText("Go").closest("[data-tone]")).toHaveAttribute("data-tone", "good");
  });

  it("shows an Incomplete version as provisional, not as a decided score", async () => {
    const v = makeVersions();
    const first = v[0] as (typeof v)[number];
    setup({ [`GET ${base}/versions`]: [{ ...first, version: 3, verdict: "incomplete", confidence: "high", overall: 7 }] });
    const table = await screen.findByRole("region", { name: "Versions" });
    const row = within(table).getAllByRole("row")[1] as HTMLElement;
    expect(row).toHaveTextContent("Incomplete");
    expect(row).toHaveTextContent("Provisional 7.0");
    expect(row).toHaveTextContent("Not meaningful yet");
    expect(row).not.toHaveTextContent("High");
  });
});
