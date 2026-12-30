import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@mye/ui";
import { assess } from "@mye/engine";

vi.mock("../../lib/engine", () => ({ assessReport: async (r: Parameters<typeof assess>[0]) => assess(r) }));
const fetchRef: { current: typeof fetch } = { current: (() => Promise.reject(new Error("unset"))) as unknown as typeof fetch };
vi.mock("../../api/client", async (orig) => {
  const m = await orig<typeof import("../../api/client")>();
  return { ...m, api: m.createApi({ fetch: (...a: Parameters<typeof fetch>) => fetchRef.current(...a) }) };
});

import { mockFetch } from "../../test/mockFetch";
import { FIXTURE_IDEA_ID, makeDimensions, makeIdea, makeReport } from "../../test/fixtures";
import { storedFor } from "../../test/scoring";
import ReportPage from "./index";

describe("Report after a re-score", () => {
  it("reads the version the re-score created as '6 → 7 since v1' on a fresh load", async () => {
    const scores = [7, 6, 6, 6, 6, 6, 6, 6, 6];
    const report = makeReport({ version: 2, dimensions: makeDimensions(scores) });
    const first = report.dimensions[0]!;
    const f = mockFetch({
      [`GET /v1/reports/${FIXTURE_IDEA_ID}/versions/latest`]: storedFor(report),
      [`GET /v1/reports/${FIXTURE_IDEA_ID}/diff`]: {
        from: 1,
        to: 2,
        scores: [{ key: first.key, label: first.label, before: 6, after: 7 }],
        findingsAdded: [],
        findingsRemoved: [],
        assumptionsAdded: [],
        assumptionsRemoved: [],
      },
      [`GET /v1/ideas/${FIXTURE_IDEA_ID}`]: makeIdea(),
    } as never);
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
    expect(await screen.findByText("6 → 7 since v1")).toBeInTheDocument();
  });
});
