import { act, render, screen } from "@testing-library/react";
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
  it("lists versions with overall before to after and shows the diff", async () => {
    const user = userEvent.setup();
    const f = setup({
      [`GET ${base}/versions`]: makeVersions(),
      [`GET ${base}/diff`]: makeReportDiff({ thesisChanged: true, sourcesAdded: [makeSource(7)], findingsRemoved: [{ id: "finding:cfo:0", persona: "cfo", text: "Removed example finding.", grounding: { kind: "estimate", method: "m" } }] }),
    });
    const list = await screen.findByRole("list", { name: "Versions" });
    expect(list).toHaveTextContent("6.1 → 6.3");
    expect(list).toHaveTextContent("n/a → 6.1");
    expect(list).toHaveTextContent("founder:local");
    await user.click(document.querySelector('[data-anchor="btn:show-change"]') as HTMLElement);
    expect(await screen.findByText("Findings added (1)")).toBeInTheDocument();
    expect(screen.getByText("Findings removed (1)")).toBeInTheDocument();
    expect(screen.getByText(/Regulatory risk: 4\.5 → 4\.8/)).toBeInTheDocument();
    expect(screen.getByText("Thesis changed.")).toBeInTheDocument();
    expect(screen.getByText("Sources added (1)")).toBeInTheDocument();
    const call = f.calls.find((c) => c.url.includes("/diff"));
    expect(call?.url).toContain("from=1");
    expect(call?.url).toContain("to=2");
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
    await screen.findByRole("option", { name: `Version ${last.version + 1}`, selected: true });
    expect(screen.getByLabelText("Compare to version")).toHaveValue(String(last.version + 1));
    expect(screen.getByLabelText("Compare from version")).toHaveValue(String(last.version));
    expect(screen.queryByLabelText(/Changes from version/)).toBeNull();
  });
});
