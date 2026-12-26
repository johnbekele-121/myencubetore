// Decision block, dimension table, rubric panel, fallback and older reports, against fixtures the real engine assessed.
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@mye/ui";
import type { Question } from "@mye/contracts";
import { rubrics } from "@mye/contracts/rubrics";
import { assess } from "@mye/engine";

// The browser engine loader needs a real browser; the Node build of the same engine stands in for it.
const assessReport = vi.fn();
vi.mock("../../lib/engine", () => ({ assessReport: (...a: unknown[]) => assessReport(...a) }));

import { INCOMPLETE_NOTE } from "../../lib/verdict";
import { FIXTURE_IDEA_ID, makeIdea } from "../../test/fixtures";
import { mockFetch } from "../../test/mockFetch";
import { SCENARIOS, scoredReport, storedFor } from "../../test/scoring";
import type { StoredVersion } from "../../api/client";
import ReportPage from "./index";

afterEach(() => vi.unstubAllGlobals());
beforeEach(() => {
  assessReport.mockReset();
  assessReport.mockImplementation(async (r: Parameters<typeof assess>[0]) => assess(r));
});

const base = `/v1/reports/${FIXTURE_IDEA_ID}`;
const question = (over: Partial<Question>): Question => ({
  id: "q-1",
  ideaId: FIXTURE_IDEA_ID,
  by: "customer",
  dimension: "problem",
  dimensionKey: "problem",
  question: "Example question: how often do couriers wait for parking?",
  why: "Example reason.",
  rubric: ["a", "b", "c", "d"],
  status: "open",
  createdAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

function setup(stored: StoredVersion, opts: { questions?: Question[]; initial?: string } = {}) {
  const f = mockFetch({
    [`GET ${base}/versions/latest`]: stored,
    [`GET /v1/ideas/${FIXTURE_IDEA_ID}`]: makeIdea(),
    [`GET /v1/ideas/${FIXTURE_IDEA_ID}/questions`]: { ideaId: FIXTURE_IDEA_ID, questions: opts.questions ?? [] },
  });
  vi.stubGlobal("fetch", f);
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={[opts.initial ?? `/ideas/${FIXTURE_IDEA_ID}/report`]}>
        <Routes>
          <Route path="ideas/:ideaId/report" element={<ReportPage />} />
        </Routes>
      </MemoryRouter>
    </ToastProvider>,
  );
  return f;
}

const block = () => document.querySelector(".rp-decision") as HTMLElement;
const verdictEl = () => document.querySelector('[data-anchor="verdict:gate"]') as HTMLElement;
const approve = () => screen.getByRole("button", { name: /Approve/ });

describe("decision block", () => {
  it("go: verdict, overall as 7.7 / 10 style, confidence, lens in words, no blockers", async () => {
    const stored = storedFor(SCENARIOS.go());
    setup(stored);
    await screen.findByText("Go");
    expect(verdictEl()).toHaveTextContent("Go");
    expect(verdictEl().querySelector("[data-tone]")).toHaveAttribute("data-tone", "good");
    expect(document.querySelector('[data-anchor="kpi:overall"]')).toHaveTextContent("8.0 / 10");
    expect(block()).toHaveTextContent("High");
    expect(block()).toHaveTextContent("Confidence is how much evidence backs a score.");
    expect(block()).toHaveTextContent("Weighted for a bootstrapped business.");
    expect(screen.queryByText("Blockers")).toBeNull();
    expect(screen.queryByText("Evidence needed")).toBeNull();
    expect(screen.queryByTestId("legacy-note")).toBeNull();
    expect(approve()).toBeEnabled();
    // one summary sentence for screen readers, wired as the description of the block
    const sum = screen.getByTestId("decision-summary");
    expect(sum).toHaveTextContent("Go. Overall 8.0 out of 10, high confidence. Weighted for a bootstrapped business.");
    expect(block()).toHaveAttribute("aria-describedby", sum.id);
    expect(assessReport).not.toHaveBeenCalled(); // the server's assessment is used as is
  });

  it("states the lens for each funding source", async () => {
    setup(storedFor(scoredReport({}, { fallback: { score: 8, sources: 3 }, funding: "vc" })));
    expect(await screen.findByText("Weighted for venture capital.")).toBeInTheDocument();
  });

  it("conditional: names the condition and keeps Approve off", async () => {
    setup(storedFor(SCENARIOS.conditional()));
    await screen.findByText("Conditional");
    expect(verdictEl().querySelector("[data-tone]")).toHaveAttribute("data-tone", "warn");
    expect(screen.getByRole("heading", { name: "Conditions" })).toBeInTheDocument();
    expect(screen.getByText("Overall 6.0 is below the gate of 6.5.")).toBeInTheDocument();
    expect(approve()).toBeDisabled();
    expect(approve()).toHaveAttribute("title", expect.stringMatching(/Meet the conditions/));
  });

  it("no-go by dealbreaker: says which dimension blocks a Go, with its score and confidence", async () => {
    setup(storedFor(SCENARIOS.dealbreaker()));
    await screen.findByText("No-go");
    expect(verdictEl().querySelector("[data-tone]")).toHaveAttribute("data-tone", "crit");
    expect(screen.getByRole("heading", { name: "Blockers" })).toBeInTheDocument();
    expect(screen.getByText("Customer pull scored 3 with medium confidence: this blocks a Go.")).toBeInTheDocument();
    expect(approve()).toBeDisabled();
  });

  it("no-go below the floor: explains it without a dealbreaker", async () => {
    setup(storedFor(SCENARIOS.belowFloor()));
    await screen.findByText("No-go");
    expect(screen.queryByText("Blockers")).toBeNull();
    expect(screen.getByText("Overall 4.0 is well below the gate of 6.5.")).toBeInTheDocument();
  });

  it("needs evidence: no go or no-go yet, an Evidence needed list in the engine's order, each with what raises it and a way to act", async () => {
    const stored = storedFor(SCENARIOS.needsEvidence());
    const a = stored.summary.assessment!;
    expect(a.missingEvidence.length).toBeGreaterThan(2);
    setup(stored, { questions: [question({ id: "q-1" }), question({ id: "q-2", status: "answered" }), question({ id: "q-9", by: "cfo", dimension: "economics", dimensionKey: "economics" })] });
    await screen.findByText("Needs evidence");
    expect(verdictEl()).toHaveTextContent("No go or no-go yet");
    expect(verdictEl().querySelector("[data-tone]")).toHaveAttribute("data-tone", "warn");
    expect(screen.getByText("Overall confidence is low: most of the weight rests on thin evidence.")).toBeInTheDocument();
    const list = screen.getByRole("heading", { name: "Evidence needed" }).parentElement as HTMLElement;
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(a.missingEvidence.length);
    const label = (k: string) => stored.report.dimensions.find((d) => d.key === k)!.label;
    a.missingEvidence.forEach((k, i) => expect(items[i]).toHaveTextContent(label(k)));
    // plain words from nextLevel
    const problem = items[a.missingEvidence.indexOf("problem")]!;
    expect(problem).toHaveTextContent("Low confidence");
    expect(problem).toHaveTextContent("To raise it: one more cited source, or an accepted answer from you, or two more findings from your profile.");
    // the open question of that dimension is one click away; answered ones are not offered
    expect(within(problem).getByRole("link", { name: "Answer 1 open question about Problem severity" })).toHaveAttribute("href", `/ideas/${FIXTURE_IDEA_ID}/qa?question=q-1`);
    expect(within(items[a.missingEvidence.indexOf("economics")]!).getByRole("link", { name: /Answer 1 open question about Unit economics/ })).toBeInTheDocument();
    // a dimension without a mapped open question still links to Q&A while the idea has open questions
    const customer = items[a.missingEvidence.indexOf("customer")]!;
    expect(within(customer).getByRole("link", { name: "Open the Q&A screen" })).toHaveAttribute("href", `/ideas/${FIXTURE_IDEA_ID}/qa`);
    expect(approve()).toBeDisabled();
    expect(approve()).toHaveAttribute("title", expect.stringMatching(/Add the evidence/));
    await userEvent.setup().click(within(customer).getByRole("button", { name: "Show findings for Customer pull" }));
    expect(document.querySelector('[data-anchor="tab:customer-pull"]')).toHaveAttribute("aria-selected", "true");
  });

  it("needs evidence with only unmapped open questions links to the Q&A screen instead of showing text with nothing to click", async () => {
    const stored = storedFor(SCENARIOS.needsEvidence());
    const { dimensionKey: _k, ...legacyQ } = question({ id: "q-old", dimension: "market" });
    setup(stored, { questions: [legacyQ as Question] });
    await screen.findByText("Needs evidence");
    const list = screen.getByRole("heading", { name: "Evidence needed" }).parentElement as HTMLElement;
    const links = within(list).getAllByRole("link", { name: "Open the Q&A screen" });
    expect(links).toHaveLength(stored.summary.assessment!.missingEvidence.length);
    expect(links[0]).toHaveAttribute("href", `/ideas/${FIXTURE_IDEA_ID}/qa`);
  });

  it("offers no Q&A link when the idea has no open questions", async () => {
    setup(storedFor(SCENARIOS.needsEvidence()));
    await screen.findByText("Needs evidence");
    expect(screen.queryByRole("link", { name: "Open the Q&A screen" })).toBeNull();
  });

  it("states why Approve is off in visible text that the button points to", async () => {
    setup(storedFor(SCENARIOS.needsEvidence()));
    await screen.findByText("Needs evidence");
    const why = screen.getByTestId("approve-why");
    expect(why).toHaveTextContent(/Approve unlocks with a Go verdict/);
    expect(approve()).toHaveAttribute("aria-describedby", why.id);
  });

  it("shows no Approve note on a Go", async () => {
    setup(storedFor(SCENARIOS.go()));
    await screen.findByText("Go");
    expect(screen.queryByTestId("approve-why")).toBeNull();
    expect(approve()).not.toHaveAttribute("aria-describedby");
  });

  it("incomplete: says how many dimensions have a score", async () => {
    setup(storedFor(SCENARIOS.incomplete()));
    await screen.findByText("Incomplete");
    expect(verdictEl()).toHaveTextContent(INCOMPLETE_NOTE);
    expect(screen.getByText("Only 2 of 9 dimensions have a score.")).toBeInTheDocument();
    // coverage is the headline; the overall and confidence are small provisional text, not big figures
    const kpi = document.querySelector('[data-anchor="kpi:overall"]') as HTMLElement;
    expect(kpi.querySelector(".rp-fig")).toHaveTextContent("2 of 9 dimensions assessed");
    expect(kpi).toHaveTextContent("Provisional score 7.0 from 2 dimensions · confidence not meaningful yet");
    expect(block()).not.toHaveTextContent("/ 10");
    expect(within(block()).queryByText("Confidence")).toBeNull();
    expect(screen.getByTestId("decision-summary")).toHaveTextContent("Incomplete. 2 of 9 dimensions assessed. Provisional score 7.0 from 2 dimensions.");
    expect(approve()).toBeDisabled();
  });
});

describe("older reports (model 1)", () => {
  it("keeps overall and verdict, shows confidence as information only, no dealbreakers, one quiet line about re-running", async () => {
    const stored = storedFor(SCENARIOS.legacy());
    expect(stored.summary.assessment?.model).toBe(1);
    setup(stored);
    await screen.findByText("Go");
    expect(document.querySelector('[data-anchor="kpi:overall"]')).toHaveTextContent("7.0 / 10");
    expect(block()).toHaveTextContent("For information only: it does not change this verdict.");
    expect(block()).not.toHaveTextContent("Weighted for");
    expect(screen.queryByText("Blockers")).toBeNull();
    expect(screen.queryByText("Evidence needed")).toBeNull();
    expect(screen.queryByText("Core")).toBeNull();
    const note = screen.getByTestId("legacy-note");
    expect(note).toHaveTextContent("This report uses the earlier scoring. Re-run it as a new idea to get the new one.");
    expect(within(note).getByRole("link", { name: "Open the brief to re-run" })).toHaveAttribute("href", `/ideas/${FIXTURE_IDEA_ID}/brief`);
  });
});

describe("summary without an assessment (older server)", () => {
  it("assesses in the browser with the engine", async () => {
    const report = SCENARIOS.dealbreaker();
    setup(storedFor(report, { withAssessment: false }));
    await screen.findByText("No-go");
    expect(assessReport).toHaveBeenCalledTimes(1);
    expect(assessReport.mock.calls[0]?.[0]).toMatchObject({ ideaId: FIXTURE_IDEA_ID, scoringModel: 2 });
    expect(screen.getByText("Customer pull scored 3 with medium confidence: this blocks a Go.")).toBeInTheDocument();
  });

  it("says the API decides when the browser engine fails too, and still shows the stored overall", async () => {
    assessReport.mockRejectedValue(new Error("no wasm"));
    const stored = storedFor(SCENARIOS.go(), { withAssessment: false });
    setup(stored);
    expect(await screen.findByText(/could not be computed here/)).toBeInTheDocument();
    expect(document.querySelector('[data-anchor="kpi:overall"]')).toHaveTextContent("8.0 / 10");
    expect(screen.getByText("Not available")).toBeInTheDocument();
    expect(approve()).toBeEnabled(); // the API decides and refuses with a 409 when it must
  });

  it("uses the stored verdict when the summary has one but no full assessment (list-style summary)", async () => {
    assessReport.mockRejectedValue(new Error("no wasm"));
    const full = storedFor(SCENARIOS.dealbreaker());
    const { assessment: _a, ...summary } = full.summary;
    setup({ ...full, summary });
    await screen.findByText("No-go");
    expect(approve()).toBeDisabled();
  });
});

describe("dimension table", () => {
  const stored = () =>
    storedFor(
      scoredReport(
        { market: { score: 8, sources: 3, rationale: "Example rationale: a dense city of couriers.", wouldChange: "Example change: a ban on bikes in bus lanes." }, economics: { score: 5, sources: 1 }, regulatory: {} },
        { fallback: { score: 8, sources: 3 } },
      ),
    );

  it("shows score with band name, confidence, weight share, a one-line rationale and the evidence count", async () => {
    const s = stored();
    const a = s.summary.assessment!;
    setup(s);
    const row = (await waitFor(() => {
      const r = document.querySelector('[data-anchor="dim:market"]') as HTMLElement;
      expect(r).toBeTruthy();
      return r;
    })) as HTMLElement;
    const da = a.dimensions.find((d) => d.key === "market")!;
    expect(within(row).getByRole("meter", { name: "Market size score" })).toHaveAttribute("aria-valuenow", "8");
    expect(row).toHaveTextContent(rubrics.market!.bands[da.band! - 1]!.name);
    expect(row).toHaveTextContent(CONF[da.confidence]);
    expect(row).toHaveTextContent(`${(da.weightShare * 100).toFixed(0)}%`);
    expect(row).toHaveTextContent("Example rationale: a dense city of couriers.");
    expect(row).toHaveTextContent("3 cited sources");
    expect(within(row).getByRole("button", { name: "Show 3 findings for Market size" })).toBeInTheDocument();
  });

  it("marks the core dimensions of the lens", async () => {
    setup(stored());
    await waitFor(() => expect(document.querySelector('[data-anchor="dim:problem"]')).toBeTruthy());
    const core = ["problem", "customer", "regulatory", "economics"]; // bootstrapped lens
    for (const k of ["market", "problem", "customer", "competition", "regulatory", "economics", "gtm", "founder", "feasibility"]) {
      const row = document.querySelector(`[data-anchor="dim:${k}"]`) as HTMLElement;
      if (core.includes(k)) expect(within(row).getByText("Core")).toBeInTheDocument();
      else expect(within(row).queryByText("Core")).toBeNull();
    }
  });

  it("expands the rationale to the full text and 'What would change this', and collapses it again", async () => {
    const user = userEvent.setup();
    setup(stored());
    const row = await waitFor(() => {
      const r = document.querySelector('[data-anchor="dim:market"]') as HTMLElement;
      expect(r).toBeTruthy();
      return r;
    });
    expect(within(row).queryByText(/What would change this/)).toBeNull();
    const btn = within(row).getByRole("button", { name: "Show more rationale for Market size" });
    expect(btn).toHaveAttribute("aria-expanded", "false");
    await user.click(btn);
    expect(within(row).getByRole("button", { name: "Show less rationale for Market size" })).toHaveAttribute("aria-expanded", "true");
    expect(within(row).getByText(/What would change this/).parentElement).toHaveTextContent("Example change: a ban on bikes in bus lanes.");
    await user.click(within(row).getByRole("button", { name: "Show less rationale for Market size" }));
    expect(within(row).queryByText(/What would change this/)).toBeNull();
  });

  it("the evidence count opens that dimension's findings", async () => {
    const user = userEvent.setup();
    setup(stored());
    const row = await waitFor(() => {
      const r = document.querySelector('[data-anchor="dim:market"]') as HTMLElement;
      expect(r).toBeTruthy();
      return r;
    });
    await user.click(within(row).getByRole("button", { name: /Show 3 findings for Market size/ }));
    expect(document.querySelector('[data-anchor="tab:market-size"]')).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByRole("heading", { name: "Market size" })).toBeInTheDocument();
  });

  it("says so for a dimension that was not assessed", async () => {
    setup(storedFor(SCENARIOS.incomplete()));
    const row = await waitFor(() => {
      const r = document.querySelector('[data-anchor="dim:customer"]') as HTMLElement;
      expect(r).toBeTruthy();
      return r;
    });
    expect(row).toHaveTextContent("Not assessed");
    expect(row).toHaveTextContent("Not assessed yet");
    expect(within(row).queryByRole("meter")).toBeNull();
  });

  it("is the shared stacked table (cards on phones): every cell carries its label", async () => {
    setup(stored());
    await waitFor(() => expect(document.querySelector('[data-anchor="dim:market"]')).toBeTruthy());
    const table = document.querySelector(".mye-table") as HTMLElement;
    expect(table).toHaveAttribute("data-stack", "true");
    const row = document.querySelector('[data-anchor="dim:market"]') as HTMLElement;
    for (const l of ["Score", "Confidence", "Weight", "Why this score", "Evidence"]) expect(row.querySelector(`[data-label="${l}"]`)).not.toBeNull();
  });
});

const CONF = { low: "Low", medium: "Medium", high: "High" } as const;

describe("rubric panel", () => {
  const open = async (tab: string) => {
    const user = userEvent.setup();
    const s = storedFor(scoredReport({ market: { score: 8, sources: 3 }, customer: { score: 3, sources: 2 } }, { fallback: { score: 8, sources: 3 } }));
    setup(s, { initial: `/ideas/${FIXTURE_IDEA_ID}/report?tab=${tab}` });
    await screen.findByRole("heading", { name: tab === "market-size" ? "Market size" : "Customer pull" });
    return { user, a: s.summary.assessment! };
  };

  it("opens from btn:show-rubric:<key> with the five bands and marks the current one", async () => {
    const { user, a } = await open("market-size");
    const btn = document.querySelector('[data-anchor="btn:show-rubric:market"]') as HTMLElement;
    expect(btn).toHaveTextContent("Show rubric");
    expect(btn).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("region", { name: "Rubric for Market size" })).toBeNull();
    await user.click(btn);
    expect(btn).toHaveAttribute("aria-expanded", "true");
    expect(btn).toHaveTextContent("Hide rubric");
    const panel = screen.getByRole("region", { name: "Rubric for Market size" });
    const bands = within(panel).getAllByRole("listitem").filter((li) => li.classList.contains("rp-band"));
    expect(bands).toHaveLength(5);
    const market = rubrics.market!;
    market.bands.forEach((b, i) => {
      expect(bands[i]).toHaveTextContent(b.name);
      expect(bands[i]).toHaveTextContent(b.summary);
      for (const c of b.criteria) expect(bands[i]).toHaveTextContent(c);
    });
    const band = a.dimensions.find((d) => d.key === "market")!.band!;
    bands.forEach((el, i) => {
      if (i + 1 === band) {
        expect(el).toHaveAttribute("aria-current", "true");
        expect(el).toHaveTextContent("Current band");
      } else {
        expect(el).not.toHaveAttribute("aria-current");
        expect(el).not.toHaveTextContent("Current band");
      }
    });
    await user.click(btn);
    expect(screen.queryByRole("region", { name: "Rubric for Market size" })).toBeNull();
  });

  it("shows the dimension's own rationale and the band in its page", async () => {
    await open("customer-pull");
    expect(screen.getByText(/Scored 3 \(/)).toBeInTheDocument();
    // once in the table row and once, in full, on the dimension's own page
    expect(screen.getAllByText("Example rationale for Customer pull: couriers rent by the day and the numbers are stable.")).toHaveLength(2);
  });

  it("is one control per dimension with the documented anchor shape", async () => {
    await open("customer-pull");
    expect(document.querySelectorAll('[data-anchor^="btn:show-rubric:"]')).toHaveLength(1);
    expect(document.querySelector('[data-anchor="btn:show-rubric:customer"]')).not.toBeNull();
  });
});
