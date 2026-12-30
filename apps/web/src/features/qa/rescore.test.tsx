import { act, cleanup, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { Question, Rescore, RunEvent } from "@mye/contracts";

const fetchRef: { current: typeof fetch } = { current: (() => Promise.reject(new Error("unset"))) as unknown as typeof fetch };
vi.mock("../../api/client", async (orig) => {
  const m = await orig<typeof import("../../api/client")>();
  return { ...m, api: m.createApi({ fetch: (...a: Parameters<typeof fetch>) => fetchRef.current(...a) }) };
});

import { json, mockFetch } from "../../test/mockFetch";
import { FIXTURE_IDEA_ID, makePersonaCards } from "../../test/fixtures";
import { SCENARIOS, storedFor } from "../../test/scoring";
import { anchorWrites, ANCHOR_REGISTRY } from "../../anchors";
import { ANCHOR_RE, schemas } from "@mye/contracts";
import { MAX_RESCORE_ATTEMPTS, failedText, resultText, skippedText, unchangedText } from "./rescore";
import { ApiError } from "../../api/client";
import { retryErrorText } from "./RescoreStatus";
import { useQuery } from "../../state/useQuery";
import QaPage from "./index";

vi.mock("../../lib/engine", async () => {
  const { assess } = await import("@mye/engine");
  return { assessReport: async (r: Parameters<typeof assess>[0]) => assess(r) };
});

const base = `/v1/ideas/${FIXTURE_IDEA_ID}`;
const RUN = "rescore-0123456789ab";
const LABEL = "Market size";

const rs = (over: Partial<Rescore> = {}): Rescore => ({ status: "running", dimensionKey: "market", runId: RUN, attempts: 1, ...over });
const makeQ = (rescore: Rescore | undefined, over: Partial<Question> = {}): Question => ({
  id: "q-1",
  ideaId: FIXTURE_IDEA_ID,
  by: "market",
  dimension: "market",
  question: "Example question: who pays first?",
  why: "Example reason it matters.",
  rubric: ["A", "B", "C", "D"],
  status: "accepted",
  createdAt: "2026-01-01T00:00:00.000Z",
  answer: { answer: "Example answer.", answeredAt: "2026-01-01T00:00:00.000Z" } as NonNullable<Question["answer"]>,
  ...(rescore ? { rescore } : {}),
  ...over,
});
const list = (qs: Question[]) => ({ ideaId: FIXTURE_IDEA_ID, questions: qs });
const latest = () => storedFor(SCENARIOS.conditional(), { withAssessment: true });

/** An SSE stream the test can push to. */
function liveSse() {
  let ctl!: ReadableStreamDefaultController<Uint8Array>;
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({ start: (c) => void (ctl = c) });
  return {
    response: () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
    push: (e: Record<string, unknown>) => ctl.enqueue(enc.encode(`id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify({ runId: RUN, ts: "2026-01-01T00:00:00.000Z", ...e })}\n\n`)),
  };
}

function setup(routes: Record<string, unknown>) {
  const f = mockFetch({ "GET /v1/personas": makePersonaCards(), [`GET /v1/reports/${FIXTURE_IDEA_ID}/versions/latest`]: latest(), ...(routes as object) } as never);
  fetchRef.current = f;
  vi.stubGlobal("fetch", f);
  render(
    <MemoryRouter initialEntries={[`/ideas/${FIXTURE_IDEA_ID}/qa`]}>
      <Routes>
        <Route path="ideas/:ideaId/qa" element={<QaPage />} />
      </Routes>
    </MemoryRouter>,
  );
  return f;
}
const eventsRoute = `GET /v1/runs/${RUN}/events`;
const status = () => screen.findByRole("status", { name: "Score re-check" });

describe("re-score status line", () => {
  it("shows nothing for a question without rescore", async () => {
    setup({ [`GET ${base}/questions`]: list([makeQ(undefined)]) });
    await screen.findByRole("heading", { name: /who pays first/ });
    expect(screen.queryByRole("status", { name: "Score re-check" })).not.toBeInTheDocument();
  });

  it("running: polite live line", async () => {
    setup({ [`GET ${base}/questions`]: list([makeQ(rs())]), [eventsRoute]: () => liveSse().response() });
    const el = await status();
    expect(el).toHaveTextContent(`Re-checking the ${LABEL} score…`);
    expect(el).toHaveAttribute("aria-live", "polite");
    expect(within(el).queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  });

  it("done: moved from 6 to 7 with links to the report dimension and the version", async () => {
    setup({ [`GET ${base}/questions`]: list([makeQ(rs({ status: "done", scoreBefore: 6, scoreAfter: 7, fromVersion: 3, toVersion: 4 }))]) });
    const el = await status();
    expect(el).toHaveTextContent(`${LABEL} moved from 6 to 7`);
    expect(within(el).getByRole("link", { name: `Show ${LABEL} in the report` })).toHaveAttribute("href", `/ideas/${FIXTURE_IDEA_ID}/report?tab=market-size`);
    expect(within(el).getByRole("link", { name: "See what changed in v4" })).toHaveAttribute("href", `/ideas/${FIXTURE_IDEA_ID}/versions?from=3&to=4`);
  });

  it("unchanged: says why in plain words", async () => {
    setup({ [`GET ${base}/questions`]: list([makeQ(rs({ status: "unchanged", scoreBefore: 6, scoreAfter: 6 }))]) });
    expect(await status()).toHaveTextContent(`${LABEL} stays at 6: the answer added evidence but did not change the score`);
  });

  it.each([10, 1])("unchanged at the end of the scale (%s): stays there, never says it moved", async (score) => {
    setup({ [`GET ${base}/questions`]: list([makeQ(rs({ status: "unchanged", scoreBefore: score, scoreAfter: score }))]) });
    const el = await status();
    expect(el).toHaveTextContent(`${LABEL} stays at ${score}: the answer added evidence but did not change the score`);
    expect(el).not.toHaveTextContent(/moved/);
  });

  it.each(["legacy-report", "unassessed", "manual-score"])("skipped (%s): reason, no button", async (note) => {
    setup({ [`GET ${base}/questions`]: list([makeQ(rs({ status: "skipped", note }))]) });
    const el = await status();
    expect(el).toHaveTextContent(skippedText(note));
    expect(within(el).queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  });

  it.each([
    ["busy", /another re-check/],
    ["timeout", /took too long/],
    ["provider", /model provider failed/],
    ["interrupted", /interrupted/],
    ["rejected: score outside the allowed range", /rules rejected: score outside the allowed range/],
  ])("failed (%s): reason and a Retry button", async (note, re) => {
    setup({ [`GET ${base}/questions`]: list([makeQ(rs({ status: "failed", note, attempts: 1 }))]) });
    const el = await status();
    expect(el).toHaveTextContent(re);
    expect(el).toHaveTextContent("Attempt 1 of 3.");
    expect(screen.getByRole("button", { name: "Retry" })).toHaveAttribute("data-anchor", "btn:retry-rescore:q-1");
  });

  it.each([
    ["budget", /daily token budget is used up/, /Retry tomorrow, or raise the daily token budget in Settings\./, /Raise the daily token budget in Settings\./],
    ["validation", /could no longer be changed by a re-check/, /Retry to check it against the latest report\./, /Re-run due diligence to score the idea again\./],
    ["internal", /ended without a decision/, /Retry to run it again\./, /Re-run due diligence to score the idea again\./],
    ["cancelled", /cancelled before it finished/, /Retry to run it again\./, /Re-run due diligence to score the idea again\./],
  ])("failed (%s): says what happened and what to do with a retry left", async (note, what, retry) => {
    setup({ [`GET ${base}/questions`]: list([makeQ(rs({ status: "failed", note, attempts: 1 }))]) });
    const el = await status();
    expect(el).toHaveTextContent(what);
    expect(el).toHaveTextContent(retry);
    expect(el).not.toHaveTextContent(/provider/);
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it.each([
    ["budget", /Raise the daily token budget in Settings\./],
    ["validation", /Re-run due diligence to score the idea again\./],
    ["internal", /Re-run due diligence to score the idea again\./],
    ["cancelled", /Re-run due diligence to score the idea again\./],
  ])("failed (%s), no retry left: says what to change and does not offer Retry", async (note, next) => {
    setup({ [`GET ${base}/questions`]: list([makeQ(rs({ status: "failed", note, attempts: MAX_RESCORE_ATTEMPTS }))]) });
    const el = await status();
    expect(el).toHaveTextContent(next);
    expect(el).not.toHaveTextContent(/Retry/);
  });

  it("attempts exhausted: no button, says so", async () => {
    setup({ [`GET ${base}/questions`]: list([makeQ(rs({ status: "failed", note: "timeout", attempts: MAX_RESCORE_ATTEMPTS }))]) });
    const el = await status();
    expect(el).toHaveTextContent("All 3 attempts are used, so there is no retry.");
    expect(within(el).queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  });

  it("a failure with no attempt counted shows Retry and no attempt counter", async () => {
    setup({ [`GET ${base}/questions`]: list([makeQ(rs({ status: "failed", note: "busy", attempts: 0 }))]) });
    const el = await status();
    expect(el).toHaveTextContent(/another re-check/);
    expect(el).not.toHaveTextContent(/Attempt/);
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("unchanged without a run (the answer added no finding) does not claim it added evidence", async () => {
    const { runId: _, ...noRun } = rs({ status: "unchanged", attempts: 0 });
    setup({ [`GET ${base}/questions`]: list([makeQ(noRun)]) });
    const el = await status();
    expect(el).toHaveTextContent(`The answer added no new evidence, so the ${LABEL} score was not re-checked.`);
    expect(el).not.toHaveTextContent("added evidence but");
    expect(unchangedText(LABEL, rs({ status: "unchanged" }))).toContain("added evidence but");
  });

  it.each([
    ["legacy-report", /This report is from before the current scoring/],
    ["unassessed", /This dimension is not assessed yet/],
    ["manual-score", /You set this score yourself/],
  ] as const)("skipReason %s reads as before", async (skipReason, re) => {
    setup({ [`GET ${base}/questions`]: list([makeQ(rs({ status: "skipped", skipReason }))]) });
    expect(await status()).toHaveTextContent(re);
  });

  it.each([
    ["busy", /another re-check/],
    ["timeout", /took too long/],
    ["provider", /model provider failed/],
    ["interrupted", /interrupted/],
  ] as const)("failReason %s reads as before and keeps Retry", async (failReason, re) => {
    setup({ [`GET ${base}/questions`]: list([makeQ(rs({ status: "failed", failReason }))]) });
    expect(await status()).toHaveTextContent(re);
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("failReason rejected shows the detail held in note, even when it reads like a reason", async () => {
    setup({ [`GET ${base}/questions`]: list([makeQ(rs({ status: "failed", failReason: "rejected", note: "busy." }))]) });
    expect(await status()).toHaveTextContent("The re-check proposed a change that the report rules rejected: busy. Attempt 1 of 3.");
  });

  it.each([1, MAX_RESCORE_ATTEMPTS])("no_finding (attempt %s): says why, with no Retry and nothing about attempts", async (attempts) => {
    setup({ [`GET ${base}/questions`]: list([makeQ(rs({ status: "failed", failReason: "no_finding", attempts }))]) });
    const el = await status();
    expect(el.textContent).toBe("The score could not be re-checked: the answer added no finding to the report, so there was nothing new to weigh. ");
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  });

  it("a compact row reads the typed reason", () => {
    expect(resultText(rs({ status: "failed", failReason: "timeout" }))).toBe(failedText("timeout"));
    expect(resultText(rs({ status: "skipped", skipReason: "manual-score" }))).toBe(skippedText("manual-score"));
  });

  it("unknown failure note still reads sensibly", () => {
    expect(failedText("something-new")).toBe("The score could not be re-checked.");
    expect(failedText(undefined)).toBe("The score could not be re-checked.");
  });
});

// The lists come from the contract, so a new value without a text fails here as well as in typecheck.
const { Rescore: RESCORE, RescoreRefusalCode: REFUSAL } = schemas.qa.$defs;
const SKIP_REASONS = RESCORE.properties.skipReason.enum;
const FAIL_REASONS = RESCORE.properties.failReason.enum;
const CONFLICT_CODES = REFUSAL.enum;

describe("every reason the API can give", () => {
  it("each skip and failure reason has its own text", () => {
    const texts = [...SKIP_REASONS.map((n) => skippedText(n)), ...FAIL_REASONS.map((n) => failedText(n))];
    for (const t of texts) {
      expect(t.trim()).not.toBe("");
      expect([skippedText(undefined), failedText(undefined)]).not.toContain(t);
    }
    expect(new Set(texts).size).toBe(texts.length);
  });

  it("carries no text for a skip note the API never sends", () => {
    expect(skippedText("no-dimension")).toBe(skippedText(undefined));
  });

  it("each retry refusal code has its own text", () => {
    const fallback = retryErrorText(new ApiError(409, "conflict"));
    const texts = CONFLICT_CODES.map((code) => retryErrorText(new ApiError(409, "conflict", [], { error: "conflict", code })));
    for (const t of texts) expect(t).not.toBe(fallback);
    expect(new Set(texts).size).toBe(texts.length);
  });
});

describe("retry", () => {
  const failed = () => makeQ(rs({ status: "failed", note: "provider", attempts: 1 }));

  it("posts the retry, disables while in flight, then shows running", async () => {
    const user = userEvent.setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reads = 0;
    const f = setup({
      [`GET ${base}/questions`]: () => (++reads === 1 ? list([failed()]) : list([makeQ(rs({ status: "running", attempts: 2 }))])),
      [`POST ${base}/questions/q-1/rescore`]: async () => {
        await gate;
        return json({ rescore: rs({ status: "running", attempts: 2 }) }, 202);
      },
      [eventsRoute]: () => liveSse().response(),
    });
    const btn = await screen.findByRole("button", { name: "Retry" });
    await user.click(btn);
    await waitFor(() => expect(screen.getByRole("button", { name: /Retry/ })).toBeDisabled());
    await user.click(screen.getByRole("button", { name: /Retry/ }));
    release();
    expect(await screen.findByText(`Re-checking the ${LABEL} score…`)).toBeInTheDocument();
    expect(f.calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("409 shows a clear message", async () => {
    const user = userEvent.setup();
    setup({ [`GET ${base}/questions`]: list([failed()]), [`POST ${base}/questions/q-1/rescore`]: json({ error: "conflict" }, 409) });
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/cannot start now/);
  });

  it("422 says the report is from before the current scoring", async () => {
    const user = userEvent.setup();
    setup({ [`GET ${base}/questions`]: list([failed()]), [`POST ${base}/questions/q-1/rescore`]: json({ error: "legacy_report" }, 422) });
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/before the current scoring/);
  });
});

describe("live region", () => {
  const liveRegion = () => within(screen.getByRole("region", { name: "Question detail" })).getAllByRole("status").find((el) => el.classList.contains("qa-rescore-live"));
  const without = (over: Partial<Question>): Question => {
    const { answer: _, ...q } = makeQ(undefined, over);
    return q;
  };

  it.each([
    ["a first answer", without({ status: "open" }), "Your answer"],
    ["a second answer to the same question", makeQ(undefined, { status: "answered" }), "Answer again"],
  ])("is mounted before there is any text, and %s writes into the same element", async (_name, question, field) => {
    const user = userEvent.setup();
    let posted = false;
    setup({
      [`GET ${base}/questions`]: () => list([posted ? { ...question, status: "accepted" as const, rescore: rs() } : question]),
      [`POST ${base}/answers`]: () => {
        posted = true;
        return json({ verdict: { verdict: "accepted", summary: "Example summary.", checks: [] }, rescore: rs() }, 202);
      },
      [eventsRoute]: () => liveSse().response(),
    });
    await screen.findByRole("heading", { name: /who pays first/ });
    const before = liveRegion();
    expect(before).toBeDefined();
    expect(before).toBeEmptyDOMElement();
    expect(before).toHaveAttribute("aria-live", "polite");
    await user.type(screen.getByRole("textbox", { name: field }), "Example answer.");
    await user.click(screen.getByRole("button", { name: "Submit answer" }));
    await waitFor(() => expect(before).toHaveTextContent(`Re-checking the ${LABEL} score…`));
    expect(liveRegion()).toBe(before);
    expect(await status()).toBe(before);
  });

  it("holds the status text only: the Retry button and its error are outside it", async () => {
    const user = userEvent.setup();
    setup({ [`GET ${base}/questions`]: list([makeQ(rs({ status: "failed", note: "provider" }))]), [`POST ${base}/questions/q-1/rescore`]: json({ error: "conflict" }, 409) });
    const el = await status();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    const alert = await screen.findByRole("alert");
    expect(el).not.toContainElement(alert);
    expect(el).not.toContainElement(screen.getByRole("button", { name: "Retry" }));
  });
});

describe("live follow", () => {
  it("refreshes the question, report and versions on events, then shows the result", async () => {
    const sse = liveSse();
    let reads = 0;
    let reportReads = 0;
    const f = setup({
      [`GET ${base}/questions`]: () => (++reads < 2 ? list([makeQ(rs())]) : list([makeQ(rs({ status: "done", scoreBefore: 6, scoreAfter: 7, fromVersion: 1, toVersion: 2 }))])),
      [`GET /v1/reports/${FIXTURE_IDEA_ID}/versions/latest`]: () => (++reportReads, latest()),
      [eventsRoute]: () => sse.response(),
    });
    await screen.findByText(`Re-checking the ${LABEL} score…`);
    await waitFor(() => expect(f.calls.some((c) => c.url.includes("/events"))).toBe(true));
    const reportBefore = reportReads;
    await act(async () => sse.push({ seq: 1_000_001, type: "report.version.created", version: 2, overallAfter: 6, changed: [] } satisfies Partial<RunEvent>));
    await waitFor(() => expect(reportReads).toBeGreaterThan(reportBefore));
    expect(await screen.findByText(/moved from 6 to 7/)).toBeInTheDocument();
  });

  it("run.done re-reads the question even when no version event came", async () => {
    const sse = liveSse();
    let reads = 0;
    setup({
      [`GET ${base}/questions`]: () => (++reads < 2 ? list([makeQ(rs())]) : list([makeQ(rs({ status: "unchanged", scoreBefore: 6, scoreAfter: 6 }))])),
      [eventsRoute]: () => sse.response(),
    });
    await screen.findByText(`Re-checking the ${LABEL} score…`);
    await act(async () => sse.push({ seq: 0, type: "run.done", tokensIn: 1, tokensOut: 1, costUsd: 0 }));
    expect(await screen.findByText(/stays at 6/)).toBeInTheDocument();
  });

  it("a refresh mid-run reads the status from the question and resubscribes", async () => {
    const f = setup({ [`GET ${base}/questions`]: list([makeQ(rs())]), [eventsRoute]: () => liveSse().response() });
    await screen.findByText(`Re-checking the ${LABEL} score…`);
    await waitFor(() => expect(f.calls.filter((c) => c.url.includes(`/v1/runs/${RUN}/events`))).toHaveLength(1));
  });

  it("falls back to re-reading the question when the stream is unavailable", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let reads = 0;
      setup({
        [`GET ${base}/questions`]: () => (++reads < 2 ? list([makeQ(rs())]) : list([makeQ(rs({ status: "done", scoreBefore: 6, scoreAfter: 7 }))])),
        [eventsRoute]: json({ error: "gone" }, 404),
      });
      await screen.findByText(`Re-checking the ${LABEL} score…`);
      expect(await screen.findByText(/moved from 6 to 7/)).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops the stream on unmount", async () => {
    let aborted = false;
    const f = mockFetch({
      "GET /v1/personas": makePersonaCards(),
      [`GET /v1/reports/${FIXTURE_IDEA_ID}/versions/latest`]: latest(),
      [`GET ${base}/questions`]: list([makeQ(rs())]),
    } as never);
    const wrapped = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/events")) {
        init?.signal?.addEventListener("abort", () => (aborted = true));
        return Promise.resolve(liveSse().response());
      }
      return f(input, init);
    }) as typeof fetch;
    fetchRef.current = wrapped;
    vi.stubGlobal("fetch", wrapped);
    const { unmount } = render(
      <MemoryRouter initialEntries={[`/ideas/${FIXTURE_IDEA_ID}/qa`]}>
        <Routes>
          <Route path="ideas/:ideaId/qa" element={<QaPage />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByText(`Re-checking the ${LABEL} score…`);
    await waitFor(() => expect(f.calls.length).toBeGreaterThan(0));
    unmount();
    await waitFor(() => expect(aborted).toBe(true));
  });
});

describe("after leaving Q&A", () => {
  const response = () => json({ verdict: { verdict: "accepted", summary: "Example summary.", checks: [] }, rescore: rs() }, 202);
  const answer = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.type(await screen.findByRole("textbox", { name: "Your answer" }), "Example answer.");
    await user.click(screen.getByRole("button", { name: "Submit answer" }));
  };
  const openQ = (): Question => {
    const { answer: _, ...q } = makeQ(undefined, { status: "open" });
    return q;
  };
  const retry = async (user: ReturnType<typeof userEvent.setup>) => user.click(await screen.findByRole("button", { name: "Retry" }));

  it.each([
    ["an answer", openQ(), `POST ${base}/answers`, answer],
    ["a retry", makeQ(rs({ status: "failed", note: "provider", runId: "rescore-aaaaaaaaaaaa" })), `POST ${base}/questions/q-1/rescore`, retry],
  ])("after %s, the report query is still invalidated when the re-score run ends", async (_name, question, post, act_) => {
    const user = userEvent.setup();
    const streams: ReturnType<typeof liveSse>[] = [];
    let posted = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const f = setup({
      [`GET ${base}/questions`]: () => list([posted ? makeQ(rs()) : question]),
      [post]: async () => {
        await gate;
        posted = true;
        return response();
      },
      [eventsRoute]: () => {
        const sse = liveSse();
        streams.push(sse);
        return sse.response();
      },
    });
    await act_(user);
    await waitFor(() => expect(f.calls.some((c) => c.method === "POST")).toBe(true));
    cleanup(); // the founder leaves before the response arrives
    let reads = 0;
    const report = renderHook(() => useQuery(`report:${FIXTURE_IDEA_ID}:latest`, async () => ++reads));
    await waitFor(() => expect(report.result.current.data).toBeDefined());
    await act(async () => release());
    await waitFor(() => expect(streams.length).toBeGreaterThan(0));
    const before = reads;
    await act(async () => {
      for (const sse of streams) sse.push({ seq: 0, type: "run.done", tokensIn: 1, tokensOut: 1, costUsd: 0 });
    });
    await waitFor(() => expect(reads).toBeGreaterThan(before));
  });
});

describe("anchors", () => {
  it("btn:retry-rescore:<questionId> is registered, valid and a write", () => {
    expect(ANCHOR_REGISTRY.btn?.some((e) => e.owner === "qa" && e.shape === "btn:retry-rescore:<questionId>")).toBe(true);
    expect(ANCHOR_RE.test("btn:retry-rescore:q-1")).toBe(true);
    expect(anchorWrites("btn:retry-rescore:q-1", "click")).toBe(true);
  });
});
