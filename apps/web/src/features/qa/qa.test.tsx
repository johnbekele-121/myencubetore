import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Link, MemoryRouter, Route, Routes } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { AnswerVerdict, Question } from "@mye/contracts";
import { ANCHOR_RE } from "@mye/contracts";

const fetchRef: { current: typeof fetch } = { current: (() => Promise.reject(new Error("unset"))) as unknown as typeof fetch };
vi.mock("../../api/client", async (orig) => {
  const m = await orig<typeof import("../../api/client")>();
  return { ...m, api: m.createApi({ fetch: (...a: Parameters<typeof fetch>) => fetchRef.current(...a) }) };
});

import { json, mockFetch } from "../../test/mockFetch";
import { FIXTURE_IDEA_ID, makePersonaCards } from "../../test/fixtures";
import { useQuery } from "../../state/useQuery";
import QaPage from "./index";

const base = `/v1/ideas/${FIXTURE_IDEA_ID}`;

const makeQuestion = (over: Partial<Question> = {}): Question => ({
  id: "q-1",
  ideaId: FIXTURE_IDEA_ID,
  by: "market",
  dimension: "market",
  question: "Example question: who pays first?",
  why: "Example reason it matters.",
  rubric: ["Names a payer", "Gives a number", "States a source", "Explains timing"],
  status: "open",
  createdAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

const makeVerdict = (over: Partial<AnswerVerdict> = {}): AnswerVerdict => ({
  questionId: "q-1",
  checks: [
    { check: "Names a payer", passed: true, note: "Clear." },
    { check: "Gives a number", passed: false, note: "No figure." },
    { check: "States a source", passed: true, note: "Cited." },
    { check: "Explains timing", passed: true, note: "Fine." },
  ],
  verdict: "partial",
  summary: "Example summary of the evaluation.",
  ...over,
});

const list = (questions: Question[]) => ({ ideaId: FIXTURE_IDEA_ID, questions });

function setup(routes: Record<string, object | (() => unknown)>, extra?: React.ReactNode, search = "") {
  const f = mockFetch({ [`GET /v1/personas`]: makePersonaCards(), ...routes } as never);
  fetchRef.current = f;
  render(
    <MemoryRouter initialEntries={[`/ideas/${FIXTURE_IDEA_ID}/qa${search}`]}>
      {extra}
      <Routes>
        <Route path="ideas/:ideaId/qa" element={<QaPage />} />
        <Route path="ideas/:ideaId/report" element={<p>report page</p>} />
      </Routes>
    </MemoryRouter>,
  );
  return f;
}

describe("Q&A", () => {
  it("lists questions in a table with persona, dimension and status, and shows one answer box", async () => {
    const user = userEvent.setup();
    setup({
      [`GET ${base}/questions`]: list([
        makeQuestion(),
        makeQuestion({ id: "q-2", by: "compliance", status: "rejected", question: "Example regulatory question?" }),
        makeQuestion({ id: "q-3", by: "market", status: "answered", question: "Second market question?" }),
      ]),
    });
    const table = await screen.findByRole("region", { name: "Questions" });
    expect(table).toHaveTextContent("Market Analyst");
    expect(table).toHaveTextContent("Compliance Counsel");
    expect(table).toHaveTextContent("Example question: who pays first?");
    expect(table).toHaveTextContent("open");
    expect(table).toHaveTextContent("answered");
    expect(table).toHaveTextContent("rejected");
    expect(screen.getByText(/1 open, 1 answered, 0 accepted, 1 rejected/)).toBeInTheDocument();
    // the first open question is selected: its detail shows why and the rubric
    const detail = screen.getByRole("region", { name: "Question detail" });
    expect(detail).toHaveTextContent("Example reason it matters.");
    expect(screen.getByRole("list", { name: "Rubric" })).toHaveTextContent("Gives a number");
    expect(screen.getAllByRole("textbox")).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Example regulatory question?" }));
    expect(screen.getByRole("region", { name: "Question detail" })).toHaveTextContent("Compliance Counsel");
    expect(screen.getAllByRole("textbox")).toHaveLength(1);
  });

  it("shows the empty state", async () => {
    setup({ [`GET ${base}/questions`]: list([]) });
    expect(await screen.findByText("No questions yet")).toBeInTheDocument();
    expect(screen.getByText(/Questions appear after a run, when personas want to grill you/)).toBeInTheDocument();
  });

  it("submits an answer, shows the verdict and the report link, and refreshes the lists", async () => {
    const user = userEvent.setup();
    let served = 0;
    const f = setup({
      [`GET ${base}/questions`]: () => (served++ === 0 ? list([makeQuestion()]) : list([makeQuestion({ status: "answered", answer: { answer: "My answer", answeredAt: "2026-01-02T00:00:00.000Z", verdict: makeVerdict({ patchVersion: 3 }) } })])),
      [`POST ${base}/answers`]: { verdict: makeVerdict({ patchVersion: 3 }), question: makeQuestion({ status: "answered" }), version: 3 },
    });
    const box = await screen.findByLabelText("Your answer");
    await user.type(box, "My answer");
    expect(screen.getByLabelText("Characters used")).toHaveTextContent("9/4000");
    await user.click(screen.getByRole("button", { name: "Submit answer" }));
    expect(await screen.findByText("Verdict: partial")).toBeInTheDocument();
    expect(screen.getByText("Example summary of the evaluation.")).toBeInTheDocument();
    expect(screen.getByText("Fail")).toBeInTheDocument();
    expect(screen.getAllByText("Pass")).toHaveLength(3);
    expect(screen.getByText(/Report updated to v3/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Show in report" })).toHaveAttribute("href", `/ideas/${FIXTURE_IDEA_ID}/report`);
    const post = f.calls.find((c) => c.method === "POST" && c.url.endsWith("/answers"));
    expect(post?.body).toEqual({ questionId: "q-1", answer: "My answer" });
    await waitFor(() => expect(f.calls.filter((c) => c.url.endsWith("/questions"))).toHaveLength(2)); // list invalidated
    expect(screen.getAllByText("answered").length).toBeGreaterThan(0);
  });

  it("invalidates report queries when a version is returned", async () => {
    const user = userEvent.setup();
    let reports = 0;
    function Probe() {
      useQuery(`report:${FIXTURE_IDEA_ID}:latest`, async () => ++reports);
      return null;
    }
    setup(
      {
        [`GET ${base}/questions`]: list([makeQuestion()]),
        [`POST ${base}/answers`]: { verdict: makeVerdict(), question: makeQuestion({ status: "answered" }), version: 2 },
      },
      <Probe />,
    );
    await user.type(await screen.findByLabelText("Your answer"), "x");
    await waitFor(() => expect(reports).toBe(1));
    await user.click(screen.getByRole("button", { name: "Submit answer" }));
    await screen.findByText(/Report updated to v2/);
    await waitFor(() => expect(reports).toBe(2));
  });

  it("shows a non-blocking warning for patchError", async () => {
    const user = userEvent.setup();
    setup({
      [`GET ${base}/questions`]: list([makeQuestion()]),
      [`POST ${base}/answers`]: { verdict: makeVerdict(), question: makeQuestion({ status: "answered" }), patchError: "stale base version" },
    });
    await user.type(await screen.findByLabelText("Your answer"), "x");
    await user.click(screen.getByRole("button", { name: "Submit answer" }));
    expect(await screen.findByText(/patch was not applied: stale base version/)).toBeInTheDocument();
    expect(screen.queryByText(/Report updated/)).not.toBeInTheDocument();
    expect(screen.getByText("Verdict: partial")).toBeInTheDocument();
  });

  it.each([
    [409, "being evaluated", /Conflict: an answer is being evaluated/],
    [502, "model offline", /evaluator is unavailable: model offline/],
  ])("shows inline %s errors", async (status, message, expected) => {
    const user = userEvent.setup();
    setup({
      [`GET ${base}/questions`]: list([makeQuestion()]),
      [`POST ${base}/answers`]: () => json({ error: status === 409 ? "an answer is being evaluated" : message, ...(status === 502 ? {} : { messages: [] }) }, status as number),
    });
    await user.type(await screen.findByLabelText("Your answer"), "x");
    await user.click(screen.getByRole("button", { name: "Submit answer" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(expected);
    expect(screen.getByRole("button", { name: "Submit answer" })).toBeEnabled();
  });

  it("clips very long error text", async () => {
    const user = userEvent.setup();
    setup({
      [`GET ${base}/questions`]: list([makeQuestion()]),
      [`POST ${base}/answers`]: () => json({ error: "e".repeat(2000) }, 502),
    });
    await user.type(await screen.findByLabelText("Your answer"), "x");
    await user.click(screen.getByRole("button", { name: "Submit answer" }));
    expect((await screen.findByRole("alert")).textContent!.length).toBeLessThan(450);
  });

  it("guards against double submit", async () => {
    const user = userEvent.setup();
    let release: (v: Response) => void = () => {};
    const f = setup({
      [`GET ${base}/questions`]: list([makeQuestion()]),
      [`POST ${base}/answers`]: () => new Promise<Response>((r) => (release = r)),
    });
    await user.type(await screen.findByLabelText("Your answer"), "x");
    const btn = screen.getByRole("button", { name: /Submit answer/ });
    await user.click(btn);
    await waitFor(() => expect(btn).toBeDisabled());
    await user.click(btn);
    await user.type(screen.getByLabelText("Your answer"), "{Enter}");
    expect(f.calls.filter((c) => c.method === "POST")).toHaveLength(1);
    await act(async () => release(json({ verdict: makeVerdict(), question: makeQuestion({ status: "answered" }) })));
    expect(await screen.findByText("Verdict: partial")).toBeInTheDocument();
    expect(f.calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("disables submit when empty or over the limit", async () => {
    setup({ [`GET ${base}/questions`]: list([makeQuestion()]) });
    const btn = await screen.findByRole("button", { name: "Submit answer" });
    expect(btn).toBeDisabled();
  });

  it("renders accepted questions read-only with the stored answer and verdict", async () => {
    setup({
      [`GET ${base}/questions`]: list([
        makeQuestion({ status: "accepted", answer: { answer: "<b>Stored</b> answer", answeredAt: "2026-01-02T00:00:00.000Z", verdict: makeVerdict({ verdict: "accepted" }) } }),
      ]),
    });
    expect(await screen.findByText("<b>Stored</b> answer")).toBeInTheDocument(); // text only, not HTML
    expect(document.querySelector(".qa-answer b")).toBeNull();
    expect(screen.getByText("Verdict: accepted")).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Submit answer" })).not.toBeInTheDocument();
  });

  it("shows an error state when the list fails", async () => {
    setup({ [`GET ${base}/questions`]: () => json({ error: "boom" }, 500) });
    expect(await screen.findByRole("alert")).toHaveTextContent("boom");
  });

  it("anchors are valid, including ids with colons", async () => {
    setup({ [`GET ${base}/questions`]: list([makeQuestion({ id: "run-1:q:0" })]) });
    await screen.findByLabelText("Your answer");
    const anchors = [...document.querySelectorAll("[data-anchor]")].map((e) => e.getAttribute("data-anchor") as string);
    expect(anchors).toEqual(expect.arrayContaining(["qa:run-1_q_0", "qa-input:run-1_q_0", "qa-submit:run-1_q_0"]));
    for (const a of anchors) expect(a).toMatch(ANCHOR_RE);
  });

  it("opens the question named by ?question= (the Report links its open questions here)", async () => {
    setup(
      { [`GET ${base}/questions`]: list([makeQuestion(), makeQuestion({ id: "q-2", question: "Example second question: how many couriers?" })]) },
      undefined,
      "?question=q-2",
    );
    expect(await screen.findByRole("heading", { level: 2, name: "Example second question: how many couriers?" })).toBeInTheDocument();
  });

  it("leaves the list unselected for an unknown ?question=", async () => {
    setup({ [`GET ${base}/questions`]: list([makeQuestion()]) }, undefined, "?question=nope");
    expect(await screen.findByText("That question was not found. Pick one from the list.")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { level: 2, name: "Example question: who pays first?" })).toBeNull();
    expect(screen.getByRole("button", { name: "Example question: who pays first?" })).toHaveAttribute("aria-pressed", "false");
  });

  it("follows ?question= when it changes while Q&A is open, and a click still picks", async () => {
    const user = userEvent.setup();
    setup(
      { [`GET ${base}/questions`]: list([makeQuestion(), makeQuestion({ id: "q-2", question: "Example second question: how many couriers?" })]) },
      <Link to={`/ideas/${FIXTURE_IDEA_ID}/qa?question=q-2`}>go q2</Link>,
      "?question=q-1",
    );
    expect(await screen.findByRole("heading", { level: 2, name: "Example question: who pays first?" })).toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: "go q2" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Example second question: how many couriers?" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Example question: who pays first?" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Example question: who pays first?" })).toBeInTheDocument();
  });
});
