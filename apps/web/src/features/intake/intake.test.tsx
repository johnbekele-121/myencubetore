import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@mye/ui";
import type { UiAction } from "@mye/contracts";
import * as client from "../../api/client";
import type { IntakeQuestion, IntakeState } from "../../api/client";
import { runSteps } from "../chat/cursor/executor";
import {
  FIXTURE_IDEA_ID,
  FIXTURE_RUN_ID,
  FUNDING_Q,
  MARKET_Q,
  BRIEF_RAW,
  makeExchange,
  makeIdea,
  makeIntake,
  makeQuestion,
} from "../../test/fixtures";
import { json, mockFetch, type Handler } from "../../test/mockFetch";
import Brief, { timing } from "./index";
import { canSkipRest, draftKey, filledCount, parseDrafts } from "./model";

const ID = FIXTURE_IDEA_ID;
const INTAKE = `/v1/ideas/${ID}/intake`;
const anchor = (a: string) => document.querySelector(`[data-anchor="${a}"]`) as HTMLElement;
const READY_BRIEF = {
  problem: "Couriers lose time parking",
  customer: "City couriers",
  payer: "Courier companies",
};

function Where() {
  const l = useLocation();
  return <p data-testid="where">{l.pathname + l.search}</p>;
}

function boot(routes: Record<string, Handler>, { idea = {} }: { idea?: Partial<client.Idea> } = {}) {
  const f = mockFetch({
    [`GET /v1/ideas/${ID}`]: makeIdea({ raw: BRIEF_RAW, currentVersion: 0, ...idea }),
    ...routes,
  });
  vi.spyOn(client, "api", "get").mockReturnValue(client.createApi({ fetch: f }));
  vi.stubGlobal("fetch", f);
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={[`/ideas/${ID}/brief`]}>
        <Routes>
          <Route path="ideas/:ideaId/brief" element={<Brief />} />
        </Routes>
        <Where />
      </MemoryRouter>
    </ToastProvider>,
  );
  return f;
}

const posts = (f: ReturnType<typeof mockFetch>) =>
  f.calls.filter((c) => c.method === "POST" && c.url === INTAKE).map((c) => c.body);

/** Turn one: country, funding, problem. */
const turn1 = (over: Partial<IntakeState> = {}): IntakeState =>
  makeIntake({
    exchanges: [makeExchange(MARKET_Q), makeExchange(FUNDING_Q), makeExchange()],
    asked: 3,
    ...over,
  });

const ANSWERED = (q: Parameters<typeof makeExchange>[0], selected: string[], text?: string) =>
  makeExchange(q, { questionId: q?.id ?? "q3", selected, ...(text ? { text } : {}) } as never);

beforeEach(() => {
  timing.conflictPollMs = 5;
});
afterEach(() => vi.restoreAllMocks());

describe("model helpers", () => {
  it("counts the 11 items from missing and decides when to offer Skip the rest", () => {
    expect(filledCount({ missing: ["market", "funding", "problem"] })).toBe(8);
    expect(filledCount({ missing: ["idea"] })).toBe(11);
    expect(canSkipRest({ status: "ask", missing: ["solution", "whyNow"] })).toBe(true);
    expect(canSkipRest({ status: "ask", missing: ["payer", "solution"] })).toBe(false);
    expect(canSkipRest({ status: "ask", missing: [] })).toBe(false);
    expect(canSkipRest({ status: "unclear", missing: ["solution"] })).toBe(false);
  });

  it("drops malformed stored drafts", () => {
    expect(parseDrafts("not json")).toEqual({});
    expect(parseDrafts(JSON.stringify({ "q1-abc": { selected: ["GB", 3], text: 5 }, bad: {}, "q2-abc": "x", q3: { selected: [], text: "old" } }))).toEqual({
      "q1-abc": { selected: ["GB"], text: "" },
    });
  });
});

describe("Brief page: starting and answering", () => {
  it("starts the intake when it was never started, showing the idea first and the questions after", async () => {
    let started = false;
    const f = boot({
      [`GET ${INTAKE}`]: () => makeIntake({ status: "none", exchanges: [], asked: 0, missing: [] }),
      [`POST ${INTAKE}`]: () => {
        started = true;
        return turn1();
      },
    });
    expect(await screen.findByText("Where will you launch first?")).toBeInTheDocument();
    expect(started).toBe(true);
    expect(posts(f)).toEqual([{}]);
    expect(screen.getByText(BRIEF_RAW)).toBeInTheDocument();
    expect(screen.getByText("Which problem hurts most?")).toBeInTheDocument();
    expect(screen.getByText("Question 3 of up to 8")).toBeInTheDocument();
    expect(screen.getByText("6 of 11 brief items filled")).toBeInTheDocument();
  });

  it("keeps Continue disabled until every open question has an answer, then posts them together", async () => {
    const user = userEvent.setup();
    let call = 0;
    const f = boot({
      [`GET ${INTAKE}`]: () => turn1(),
      [`POST ${INTAKE}`]: () => {
        call++;
        return makeIntake({
          exchanges: [
            ANSWERED(MARKET_Q, ["GB"]),
            ANSWERED(FUNDING_Q, ["angel"]),
            ANSWERED(makeQuestion(), ["o1"]),
            makeExchange({ id: "q4", field: "customer", text: "Who is the customer?" }),
          ],
          asked: 4,
          scenario: { market: "GB", funding: "angel" },
          brief: { problem: "Parking is slow" },
        });
      },
    });
    await screen.findByText("Where will you launch first?");
    const next = anchor("btn:intake-next");
    expect(next).toBeDisabled();
    await user.click(anchor("intake:q1:GB"));
    await user.click(anchor("intake:q2:angel"));
    expect(next).toBeDisabled();
    await user.click(anchor("intake:q3:o1"));
    expect(next).toBeEnabled();
    await user.click(next);
    expect(await screen.findByText("Who is the customer?")).toBeInTheDocument();
    expect(call).toBe(1);
    expect(posts(f)).toEqual([
      {
        answers: [
          { questionId: "q1", selected: ["GB"] },
          { questionId: "q2", selected: ["angel"] },
          { questionId: "q3", selected: ["o1"] },
        ],
      },
    ]);
    // answered ones collapse with their answer and an Edit action
    expect(screen.getAllByText("Parking is slow").length).toBeGreaterThan(0);
    expect(anchor("btn:intake-edit:q3")).toBeInTheDocument();
    expect(screen.getAllByText("Angel").length).toBeGreaterThan(0);
    expect(anchor("intake:q3:o1")).toBeNull();
    // summary shows the brief so far
    expect(
      within(screen.getByRole("region", { name: "Brief summary" })).getByText("Parking is slow"),
    ).toBeInTheDocument();
  });

  it("shows the thinking state while a turn runs and keeps the sent questions in view", async () => {
    const user = userEvent.setup();
    let release: (() => void) | undefined;
    boot({
      [`GET ${INTAKE}`]: () => makeIntake({ exchanges: [makeExchange()] }),
      [`POST ${INTAKE}`]: () =>
        new Promise<Response>(
          (r) =>
            (release = () =>
              r(
                json(
                  makeIntake({ status: "ready", exchanges: [ANSWERED(makeQuestion(), ["o1"])], missing: [] }),
                ),
              )),
        ) as unknown as object,
    });
    await user.click(await screen.findByRole("radio", { name: /Vans are costly/ }));
    await user.click(anchor("btn:intake-next"));
    expect(await screen.findByText("Reading your answers…")).toBeInTheDocument();
    expect(screen.getByText(BRIEF_RAW)).toBeInTheDocument();
    expect(screen.getByText("Vans are costly")).toBeInTheDocument(); // collapsed, not gone
    expect(screen.queryByRole("radio")).toBeNull();
    release?.();
    expect(await screen.findByText(/Check the summary/)).toBeInTheDocument();
    expect(screen.queryByText("Reading your answers…")).toBeNull();
  });

  it("announces new questions politely and moves focus to the first one", async () => {
    boot({ [`GET ${INTAKE}`]: () => turn1() });
    await screen.findByText("Where will you launch first?");
    const live = document.querySelector('[role="status"][aria-live="polite"]') as HTMLElement;
    await waitFor(() => expect(live).toHaveTextContent("3 new questions"));
    expect(live).toHaveTextContent("Where will you launch first?");
    await waitFor(() => expect(screen.getByRole("radio", { name: "United Kingdom" })).toHaveFocus());
  });

  it("supports multi-select and free text next to the choices", async () => {
    const user = userEvent.setup();
    const q = makeQuestion({
      id: "q4",
      field: "customer",
      kind: "multi",
      text: "Which customers?",
      options: [
        { value: "o1", label: "Couriers" },
        { value: "o2", label: "Shops" },
      ],
      allowOther: true,
    });
    const f = boot({
      [`GET ${INTAKE}`]: () => makeIntake({ exchanges: [makeExchange(q)] }),
      [`POST ${INTAKE}`]: () => makeIntake({ status: "ready", exchanges: [], missing: [] }),
    });
    await screen.findByText("Which customers?");
    await user.click(anchor("intake:q4:o1"));
    await user.click(anchor("intake:q4:o2"));
    await user.type(anchor("intake:q4:other"), "Florists");
    await user.click(anchor("btn:intake-next"));
    await waitFor(() => expect(posts(f)).toHaveLength(1));
    expect(posts(f)[0]).toEqual({
      answers: [{ questionId: "q4", selected: ["o1", "o2"], text: "Florists" }],
    });
  });

  it("accepts only free text as an answer", async () => {
    const user = userEvent.setup();
    const f = boot({
      [`GET ${INTAKE}`]: () => makeIntake({ exchanges: [makeExchange()] }),
      [`POST ${INTAKE}`]: () => makeIntake({ status: "ready", exchanges: [], missing: [] }),
    });
    await screen.findByText("Which problem hurts most?");
    await user.type(anchor("intake:q3:other"), "  Late deliveries  ");
    await user.click(anchor("btn:intake-next"));
    await waitFor(() =>
      expect(posts(f)).toEqual([{ answers: [{ questionId: "q3", text: "Late deliveries" }] }]),
    );
  });

  it("answers a country question with a quick pick or the full country select", async () => {
    const user = userEvent.setup();
    const q = makeQuestion({ ...MARKET_Q });
    const f = boot({
      [`GET ${INTAKE}`]: () => makeIntake({ exchanges: [makeExchange(q)] }),
      [`POST ${INTAKE}`]: () => makeIntake({ status: "ready", exchanges: [], missing: [] }),
    });
    await screen.findByText("Where will you launch first?");
    expect(screen.queryByLabelText("Other")).toBeNull();
    const select = anchor("intake:q1:country") as HTMLSelectElement;
    expect(select.querySelectorAll("option").length).toBeGreaterThan(240);
    await user.click(anchor("intake:q1:US"));
    expect(anchor("intake:q1:US")).toBeChecked();
    await user.selectOptions(select, "NL");
    expect(anchor("intake:q1:US")).not.toBeChecked();
    expect(select).toHaveValue("NL");
    await user.click(anchor("btn:intake-next"));
    await waitFor(() => expect(posts(f)).toEqual([{ answers: [{ questionId: "q1", selected: ["NL"] }] }]));
  });

  it("labels the country select by whether quick picks are shown", async () => {
    boot({ [`GET ${INTAKE}`]: () => makeIntake({ exchanges: [makeExchange({ ...MARKET_Q, options: [] })] }) });
    await screen.findByText("Where will you launch first?");
    expect(screen.getByLabelText("Country")).toBe(anchor("intake:q1:country"));
  });

  it("shows an optional free-text question with only the unknown choice as a field first, choice below", async () => {
    const user = userEvent.setup();
    const q = makeQuestion({ id: "q7", field: "traction", text: "Any traction yet?", options: [{ value: "unknown", label: "I don't know yet" }], allowOther: true });
    const f = boot({ [`GET ${INTAKE}`]: () => makeIntake({ exchanges: [makeExchange(q)] }), [`POST ${INTAKE}`]: () => makeIntake({ status: "ready", exchanges: [], missing: [] }) });
    await screen.findByText("Any traction yet?");
    const input = screen.getByLabelText("Your answer");
    expect(input).toBe(anchor("intake:q7:other"));
    expect(input.compareDocumentPosition(anchor("intake:q7:unknown")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.type(input, "Two pilot users");
    await user.click(anchor("intake:q7:unknown"));
    expect(input).toHaveValue("");
    await user.type(input, "Ten");
    expect(anchor("intake:q7:unknown")).not.toBeChecked();
    await user.click(anchor("btn:intake-next"));
    await waitFor(() => expect(posts(f)).toEqual([{ answers: [{ questionId: "q7", text: "Ten" }] }]));
  });

  it("records the unknown option", async () => {
    const user = userEvent.setup();
    const q = makeQuestion({
      id: "q6",
      field: "stage",
      text: "How far along are you?",
      options: [
        { value: "o1", label: "Idea only" },
        { value: "unknown", label: "I don't know yet" },
      ],
    });
    const f = boot({
      [`GET ${INTAKE}`]: () => makeIntake({ exchanges: [makeExchange(q)] }),
      [`POST ${INTAKE}`]: () => makeIntake({ status: "ready", exchanges: [], missing: [] }),
    });
    await screen.findByText("How far along are you?");
    await user.click(anchor("intake:q6:unknown"));
    await user.click(anchor("btn:intake-next"));
    await waitFor(() =>
      expect(posts(f)).toEqual([{ answers: [{ questionId: "q6", selected: ["unknown"] }] }]),
    );
  });
});

describe("Brief page: editing, skipping, restarting", () => {
  const answeredState = (over: Partial<IntakeState> = {}) =>
    makeIntake({
      exchanges: [
        ANSWERED(makeQuestion(), ["o1"]),
        makeExchange({
          id: "q4",
          field: "customer",
          text: "Who is the customer?",
          options: [
            { value: "o1", label: "Couriers" },
            { value: "o2", label: "Shops" },
          ],
        }),
      ],
      asked: 4,
      missing: ["customer", "payer"],
      ...over,
    });

  it("reopens an earlier answer, posts only that answer and continues from the new state", async () => {
    const user = userEvent.setup();
    const f = boot({
      [`GET ${INTAKE}`]: () => answeredState(),
      [`POST ${INTAKE}`]: () =>
        makeIntake({
          exchanges: [
            ANSWERED(makeQuestion(), [], "Dead batteries"),
            makeExchange({ id: "q5", field: "payer", text: "Who pays?" }),
          ],
          asked: 5,
          missing: ["payer"],
        }),
    });
    await screen.findByText("Who is the customer?");
    await user.click(anchor("btn:intake-edit:q3"));
    expect(screen.queryByText("Who is the customer?")).toBeNull(); // the open question waits while one answer is edited
    const save = anchor("btn:intake-next");
    expect(save).toHaveTextContent("Save answer");
    expect(anchor("intake:q3:o1")).toBeChecked();
    await user.type(anchor("intake:q3:other"), "Dead batteries");
    expect(anchor("intake:q3:o1")).not.toBeChecked();
    await user.click(save);
    expect(await screen.findByText("Who pays?")).toBeInTheDocument();
    expect(posts(f)).toEqual([{ answers: [{ questionId: "q3", text: "Dead batteries" }] }]);
    expect(screen.getByText("Dead batteries")).toBeInTheDocument();
  });

  it("cancelling an edit restores the open questions", async () => {
    const user = userEvent.setup();
    boot({ [`GET ${INTAKE}`]: () => answeredState() });
    await screen.findByText("Who is the customer?");
    await user.click(anchor("btn:intake-edit:q3"));
    await user.click(anchor("btn:intake-cancel"));
    expect(screen.getByText("Who is the customer?")).toBeInTheDocument();
    expect(anchor("btn:intake-next")).toHaveTextContent("Continue");
  });

  it("offers Skip the rest only when the required items are filled but optional ones remain", async () => {
    const user = userEvent.setup();
    const q = makeQuestion({
      id: "q7",
      field: "traction",
      text: "Any traction yet?",
      options: [
        { value: "o1", label: "None" },
        { value: "o2", label: "Pilot users" },
      ],
    });
    const f = boot({
      [`GET ${INTAKE}`]: () =>
        makeIntake({
          brief: READY_BRIEF,
          scenario: { market: "GB", funding: "angel" },
          missing: ["traction", "whyNow"],
          exchanges: [makeExchange(q)],
          asked: 6,
        }),
      [`POST ${INTAKE}`]: () =>
        makeIntake({ status: "ready", brief: READY_BRIEF, missing: [], exchanges: [] }),
    });
    await screen.findByText("Any traction yet?");
    await user.click(anchor("btn:intake-finish"));
    await waitFor(() => expect(posts(f)).toEqual([{ finish: true }]));
    expect(await screen.findByText(/Check the summary/)).toBeInTheDocument();
    expect(anchor("btn:intake-finish")).toBeNull();
  });

  it("does not offer Skip the rest while a required item is open", async () => {
    boot({ [`GET ${INTAKE}`]: () => makeIntake({ missing: ["payer", "traction"] }) });
    await screen.findByText("Which problem hurts most?");
    expect(anchor("btn:intake-finish")).toBeNull();
  });

  it("starts over only after a confirmation", async () => {
    const user = userEvent.setup();
    const f = boot({
      [`GET ${INTAKE}`]: () => answeredState(),
      [`POST ${INTAKE}`]: () => turn1({ exchanges: [makeExchange(MARKET_Q)], asked: 1 }),
    });
    await screen.findByText("Who is the customer?");
    await user.click(anchor("btn:intake-restart"));
    const dialog = await screen.findByRole("dialog");
    expect(posts(f)).toEqual([]);
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(posts(f)).toEqual([]);
    await user.click(anchor("btn:intake-restart"));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Start over" }));
    expect(await screen.findByText("Where will you launch first?")).toBeInTheDocument();
    expect(posts(f)).toEqual([{ restart: true }]);
  });
});

describe("Brief page: stale drafts, hard limit, failed edit", () => {
  const q = (id: string, text: string, vals: string[]) => makeQuestion({ id, text, field: id === "q2" ? "customer" : "payer", options: vals.map((v) => ({ value: v, label: `Option ${v}` })) as IntakeQuestion["options"] });

  it("does not attach old drafts to replaced questions that reuse the ids", async () => {
    const user = userEvent.setup();
    const q1 = ANSWERED(makeQuestion({ id: "q1", text: "What is the problem?" }), ["o1"]);
    let edited = false;
    boot({
      [`GET ${INTAKE}`]: () => makeIntake({ exchanges: [q1, makeExchange(q("q2", "Who is the customer?", ["o1", "o2"])), makeExchange(q("q3", "Who pays?", ["o1", "o2"]))], asked: 3 }),
      [`POST ${INTAKE}`]: () => {
        edited = true;
        return makeIntake({ exchanges: [q1, makeExchange(q("q2", "Which size is the customer?", ["o1", "o2"])), makeExchange(q("q3", "Which channel is used?", ["o2", "o3"]))], asked: 3 });
      },
    });
    await screen.findByText("Who is the customer?");
    await user.click(anchor("intake:q2:o2"));
    await user.click(anchor("intake:q3:o2"));
    expect(anchor("btn:intake-next")).toBeEnabled();
    await user.click(anchor("btn:intake-edit:q1"));
    await user.click(anchor("btn:intake-next"));
    await screen.findByText("Which size is the customer?");
    expect(edited).toBe(true);
    expect(anchor("intake:q2:o2")).not.toBeChecked();
    expect(anchor("intake:q3:o2")).not.toBeChecked();
    expect(anchor("btn:intake-next")).toBeDisabled();
    expect(draftKey(q("q2", "a", ["o1"]))).not.toBe(draftKey(q("q2", "b", ["o1"])));
  });

  it("at the question limit shows the note and offers only Start over", async () => {
    const user = userEvent.setup();
    const f = boot({
      [`GET ${INTAKE}`]: () => makeIntake({ status: "unclear", note: "Too many questions for one idea. Start over with a clearer description.", exchanges: [ANSWERED(makeQuestion(), ["o1"])], asked: 16, missing: ["payer"] }),
      [`POST ${INTAKE}`]: () => turn1({ exchanges: [makeExchange(MARKET_Q)], asked: 1 }),
    });
    const banner = await screen.findByRole("alert");
    expect(banner).toHaveTextContent("Too many questions for one idea");
    expect(screen.getAllByRole("button", { name: "Start over" })).toHaveLength(1);
    expect(anchor("btn:intake-next")).toBeNull();
    expect(anchor("btn:start-run")).toBeNull();
    expect(anchor("btn:intake-finish")).toBeNull();
    expect(posts(f)).toEqual([]); // no automatic retry
    await user.click(anchor("btn:intake-restart"));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Start over" }));
    expect(await screen.findByText("Where will you launch first?")).toBeInTheDocument();
  });

  it("a failed edit on a ready brief offers Try again, not Start, and a retry returns to ready with the edit", async () => {
    const user = userEvent.setup();
    let posted = 0;
    const answeredAll = makeIntake({ status: "ask", exchanges: [ANSWERED(makeQuestion(), [], "Dead batteries")], missing: [], brief: { ...READY_BRIEF, problem: "Dead batteries" }, scenario: { market: "GB", funding: "angel" } });
    const f = boot({
      [`GET ${INTAKE}`]: () => answeredAll,
      [`POST ${INTAKE}`]: () => (++posted === 1 ? json({ error: "model timeout" }, 504) : makeIntake({ ...answeredAll, status: "ready" })),
    });
    const banner = await screen.findByRole("alert");
    expect(banner).toHaveTextContent("The model did not answer");
    expect(anchor("btn:start-run")).toBeNull();
    await user.click(within(banner).getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "Start due diligence" })).toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "Brief summary" })).getByText("Dead batteries")).toBeInTheDocument();
    expect(posts(f)).toEqual([{}, {}]);
  });
});

describe("Brief page: unclear ideas", () => {
  it("shows the server note and the clarifying question, never a start button", async () => {
    boot({
      [`GET ${INTAKE}`]: () =>
        makeIntake({
          status: "unclear",
          note: "That is not enough to go on yet.",
          exchanges: [
            makeExchange({
              id: "q1",
              field: "idea",
              kind: "text",
              text: "What does the product do?",
              options: [],
              allowOther: true,
            }),
          ],
          missing: ["idea", "problem"],
        }),
    });
    const banner = await screen.findByRole("alert");
    expect(banner).toHaveTextContent("That is not enough to go on yet.");
    expect(screen.getByText("What does the product do?")).toBeInTheDocument();
    expect(anchor("btn:start-run")).toBeNull();
    expect(anchor("btn:rerun-copy")).toBeNull();
  });
});

describe("Brief page: scenario in the summary", () => {
  it("edits market and funding at any time through PATCH, then refreshes the questions", async () => {
    const user = userEvent.setup();
    const f = boot({
      [`GET ${INTAKE}`]: () => makeIntake({ scenario: { market: "GB", funding: "angel" } }),
      [`PATCH /v1/ideas/${ID}`]: () => makeIdea({ scenario: { market: "DE" } }),
      [`POST ${INTAKE}`]: () => makeIntake({ scenario: { market: "DE", funding: "angel" } }),
    });
    await screen.findByText("Which problem hurts most?");
    const select = anchor("scn:market:country") as HTMLSelectElement;
    expect(select).toHaveValue("GB");
    expect(screen.getByText("Launching in United Kingdom.")).toBeInTheDocument();
    await user.selectOptions(select, "DE");
    await waitFor(() => expect(posts(f)).toEqual([{}]));
    expect(f.calls.find((c) => c.method === "PATCH")?.body).toEqual({ scenario: { market: "DE", funding: "angel" } });
    await waitFor(() => expect(screen.getByText("Launching in Germany.")).toBeInTheDocument());
    await user.click(anchor("scn:funding:vc"));
    await waitFor(() => expect(f.calls.filter((c) => c.method === "PATCH")).toHaveLength(2));
    expect(f.calls.filter((c) => c.method === "PATCH")[1]?.body).toEqual({
      scenario: { market: "DE", funding: "vc" },
    });
  });

  it("only re-reads the state when the brief is already ready", async () => {
    const user = userEvent.setup();
    let gets = 0;
    const f = boot({
      [`GET ${INTAKE}`]: () => (
        gets++,
        makeIntake({
          status: "ready",
          exchanges: [],
          missing: [],
          brief: READY_BRIEF,
          scenario: { market: "GB", funding: "angel" },
        })
      ),
      [`PATCH /v1/ideas/${ID}`]: () => makeIdea(),
    });
    await screen.findByText("Start due diligence");
    await user.click(anchor("scn:funding:grant"));
    await waitFor(() => expect(gets).toBe(2));
    expect(posts(f)).toEqual([]);
  });
});

describe("Brief page: ready", () => {
  const ready = () =>
    makeIntake({
      status: "ready",
      exchanges: [ANSWERED(makeQuestion(), ["o1"])],
      missing: [],
      brief: { ...READY_BRIEF, solution: "unknown" },
      scenario: { market: "GB", funding: "angel" },
      asked: 6,
    });

  it("turns the summary into the confirmation step and starts the run exactly like before", async () => {
    const user = userEvent.setup();
    const f = boot({
      [`GET ${INTAKE}`]: ready,
      "POST /v1/runs": () => json({ runId: FIXTURE_RUN_ID, ideaId: ID }, 202),
      [`GET /v1/runs/${FIXTURE_RUN_ID}/events`]: () =>
        new Response(new ReadableStream({ start() {} }), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    });
    const summary = await screen.findByRole("region", { name: "Brief summary" });
    expect(within(summary).getByText("11 of 11 brief items filled")).toBeInTheDocument();
    expect(within(summary).getByText("Couriers lose time parking")).toBeInTheDocument();
    expect(within(summary).getByText("Unknown")).toBeInTheDocument();
    expect(within(summary).getAllByText("Not answered yet").length).toBeGreaterThan(0);
    expect(screen.queryByText(/Question \d+ of up to/)).toBeNull();
    expect(anchor("btn:rerun-copy")).toBeNull();
    expect(document.querySelectorAll('[data-anchor="btn:start-run"]')).toHaveLength(1);
    // the confirmation comes before the transcript in the DOM, so it is first on a phone
    const confirm = screen.getByRole("region", { name: "Start due diligence" });
    expect(confirm.compareDocumentPosition(screen.getByText(BRIEF_RAW)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.click(anchor("btn:start-run"));
    await waitFor(() =>
      expect(screen.getByTestId("where")).toHaveTextContent(`/ideas/${ID}/desk?run=${FIXTURE_RUN_ID}`),
    );
    expect(f.calls.find((c) => c.url === "/v1/runs")?.body).toEqual({ ideaId: ID });
  });

  it("offers a re-run as a new idea when a report exists, and opens the copy's brief", async () => {
    const user = userEvent.setup();
    const f = boot(
      {
        [`GET ${INTAKE}`]: ready,
        "POST /v1/ideas": () =>
          json(makeIdea({ id: "copy-of-example", currentVersion: 0, intakeStatus: "ready" }), 201),
      },
      { idea: { currentVersion: 2 } },
    );
    await screen.findByRole("region", { name: "Brief summary" });
    expect(anchor("btn:start-run")).toBeNull();
    await user.click(await screen.findByRole("button", { name: "Re-run as a new idea" }));
    await waitFor(() =>
      expect(screen.getByTestId("where")).toHaveTextContent("/ideas/copy-of-example/brief"),
    );
    expect(f.calls.find((c) => c.method === "POST" && c.url === "/v1/ideas")?.body).toEqual({ copyOf: ID });
    expect(f.calls.some((c) => c.url === "/v1/runs")).toBe(false);
  });

  it("explains a 409 brief_incomplete and re-reads the state", async () => {
    const user = userEvent.setup();
    let gets = 0;
    boot({
      [`GET ${INTAKE}`]: () => (gets++, ready()),
      "POST /v1/runs": () => json({ error: "brief_incomplete" }, 409),
    });
    await user.click(await screen.findByRole("button", { name: "Start due diligence" }));
    expect(await screen.findByText(/brief is not complete yet/)).toBeInTheDocument();
    await waitFor(() => expect(gets).toBe(2));
  });

  it("shows a toast when starting the run fails for another reason, and can retry", async () => {
    const user = userEvent.setup();
    let n = 0;
    boot({
      [`GET ${INTAKE}`]: ready,
      "POST /v1/runs": () =>
        ++n === 1
          ? json({ error: "daily token budget reached" }, 429)
          : json({ runId: FIXTURE_RUN_ID, ideaId: ID }, 202),
      [`GET /v1/runs/${FIXTURE_RUN_ID}/events`]: () =>
        new Response(new ReadableStream({ start() {} }), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    });
    await user.click(await screen.findByRole("button", { name: "Start due diligence" }));
    expect(await screen.findByText(/Daily token budget reached/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Start due diligence" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("run="));
  });
});

describe("Brief page: errors and resuming", () => {
  it("shows a retry for a model failure, syncs with what the server kept, and retries with an empty POST", async () => {
    const user = userEvent.setup();
    let attempt = 0;
    let kept = false;
    const f = boot({
      [`GET ${INTAKE}`]: () =>
        kept
          ? makeIntake({ exchanges: [ANSWERED(makeQuestion(), ["o1"])], asked: 3 })
          : makeIntake({ exchanges: [makeExchange()] }),
      [`POST ${INTAKE}`]: () => {
        attempt++;
        if (attempt === 1) {
          kept = true;
          return json({ error: "model timeout" }, 504);
        }
        return makeIntake({
          exchanges: [
            ANSWERED(makeQuestion(), ["o1"]),
            makeExchange({ id: "q4", field: "customer", text: "Who is the customer?" }),
          ],
          asked: 4,
        });
      },
    });
    await user.click(await screen.findByRole("radio", { name: /Parking is slow/ }));
    await user.click(anchor("btn:intake-next"));
    const banner = await screen.findByRole("alert");
    expect(banner).toHaveTextContent("The model did not answer");
    expect(screen.getByRole("button", { name: /Edit answer: Which problem/ })).toBeInTheDocument(); // the kept answer, collapsed
    await user.click(within(banner).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Who is the customer?")).toBeInTheDocument();
    expect(posts(f)).toEqual([{ answers: [{ questionId: "q3", selected: ["o1"] }] }, {}]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("maps a budget error to a plain message", async () => {
    const user = userEvent.setup();
    boot({
      [`GET ${INTAKE}`]: () => makeIntake({ exchanges: [makeExchange()] }),
      [`POST ${INTAKE}`]: () => json({ error: "daily token budget reached" }, 429),
    });
    await user.click(await screen.findByRole("radio", { name: /Parking is slow/ }));
    await user.click(anchor("btn:intake-next"));
    expect(await screen.findByText("Daily token budget reached")).toBeInTheDocument();
    expect(screen.getByText(/Settings, under Budget and limits/)).toBeInTheDocument();
  });

  it("waits and re-reads on 409 until the running turn has produced questions", async () => {
    let gets = 0;
    const f = boot({
      [`GET ${INTAKE}`]: () => {
        gets++;
        return gets <= 2
          ? makeIntake({ status: "none", exchanges: [], asked: 0, missing: [] })
          : makeIntake({ exchanges: [makeExchange()] });
      },
      [`POST ${INTAKE}`]: () => json({ error: "a turn is already running" }, 409),
    });
    expect(await screen.findByText("Which problem hurts most?")).toBeInTheDocument();
    expect(gets).toBe(3);
    expect(posts(f)).toEqual([{}]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows an error with Try again when the state cannot be loaded", async () => {
    const user = userEvent.setup();
    let n = 0;
    boot({
      [`GET ${INTAKE}`]: () =>
        ++n === 1 ? json({ error: "boom" }, 500) : makeIntake({ exchanges: [makeExchange()] }),
    });
    expect(await screen.findByText("Something went wrong")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Which problem hurts most?")).toBeInTheDocument();
  });

  it("resumes: answered questions collapsed, pending ones open, drafts restored from before the reload", async () => {
    const q4 = makeQuestion({ id: "q4", field: "customer", text: "Who is the customer?", options: [{ value: "o1", label: "Couriers" }, { value: "o2", label: "Shops" }] });
    sessionStorage.setItem(`mye.v1.draft:intake:${ID}`, JSON.stringify({ [draftKey(q4)]: { selected: ["o2"], text: "" } }));
    boot({
      [`GET ${INTAKE}`]: () =>
        makeIntake({
          exchanges: [
            ANSWERED(makeQuestion(), ["o3"]),
            makeExchange({
              id: "q4",
              field: "customer",
              text: "Who is the customer?",
              options: [
                { value: "o1", label: "Couriers" },
                { value: "o2", label: "Shops" },
              ],
            }),
          ],
          asked: 4,
        }),
    });
    expect(await screen.findByText("Who is the customer?")).toBeInTheDocument();
    expect(screen.getByText("Batteries run out")).toBeInTheDocument();
    expect(anchor("intake:q4:o2")).toBeChecked();
    expect(anchor("btn:intake-next")).toBeEnabled();
  });

  it("stores unsent answers so a reload keeps them, and drops them once the question is answered", async () => {
    const user = userEvent.setup();
    boot({
      [`GET ${INTAKE}`]: () => makeIntake({ exchanges: [makeExchange()] }),
      [`POST ${INTAKE}`]: () =>
        makeIntake({ status: "ready", exchanges: [ANSWERED(makeQuestion(), ["o1"])], missing: [] }),
    });
    await user.click(await screen.findByRole("radio", { name: /Parking is slow/ }));
    expect(JSON.parse(sessionStorage.getItem(`mye.v1.draft:intake:${ID}`) as string)).toEqual({
      [draftKey(makeQuestion())]: { selected: ["o1"], text: "" },
    });
    await user.click(anchor("btn:intake-next"));
    await screen.findByText(/Check the summary/);
    expect(sessionStorage.getItem(`mye.v1.draft:intake:${ID}`)).toBeNull();
  });

  it("asks again, once, when answers were saved but no questions are open (a failed turn before the reload)", async () => {
    const f = boot({
      [`GET ${INTAKE}`]: () => makeIntake({ exchanges: [ANSWERED(makeQuestion(), ["o1"])], asked: 3 }),
      [`POST ${INTAKE}`]: () =>
        makeIntake({
          exchanges: [
            ANSWERED(makeQuestion(), ["o1"]),
            makeExchange({ id: "q4", field: "customer", text: "Who is the customer?" }),
          ],
          asked: 4,
        }),
    });
    expect(await screen.findByText("Who is the customer?")).toBeInTheDocument();
    expect(posts(f)).toEqual([{}]);
  });
});

describe("agent cursor and the brief page", () => {
  it("clicks a chip, types into the other field and selects a country through the anchors", async () => {
    boot({ [`GET ${INTAKE}`]: () => turn1() });
    await screen.findByText("Where will you launch first?");
    const act = (
      step: number,
      kind: UiAction["kind"],
      a: string,
      extra: Partial<UiAction> = {},
    ): UiAction => ({ step, kind, anchor: a, label: `step ${step}`, ...extra });
    const confirmed: string[] = [];
    const res = await runSteps(
      [
        act(0, "click", "intake:q2:angel"),
        act(1, "type", "intake:q3:other", { text: "Dead batteries" }),
        act(2, "select", "intake:q1:country", { value: "NL" }),
        act(3, "click", "btn:intake-next"),
      ],
      {
        moveCursor: () => undefined,
        confirm: async (a) => (confirmed.push(a.anchor), false), // the write steps must ask first; this run says no
        onStep: () => undefined,
        sleep: async () => undefined,
        reducedMotion: true,
        timings: { waitMs: 50 },
      },
      new AbortController().signal,
    );
    expect(res.map((r) => r.status)).toEqual(["done", "skipped", "skipped", "skipped"]);
    expect(confirmed).toEqual(["intake:q3:other", "intake:q1:country", "btn:intake-next"]);
    expect(anchor("intake:q2:angel")).toBeChecked(); // a chip click is only a draft choice and needs no confirmation
  });

  it("fills the answers once the user allows the writes", async () => {
    boot({ [`GET ${INTAKE}`]: () => turn1() });
    await screen.findByText("Where will you launch first?");
    const act = (
      step: number,
      kind: UiAction["kind"],
      a: string,
      extra: Partial<UiAction> = {},
    ): UiAction => ({ step, kind, anchor: a, label: `step ${step}`, ...extra });
    await runSteps(
      [
        act(0, "select", "intake:q1:country", { value: "NL" }),
        act(1, "click", "intake:q2:vc"),
        act(2, "type", "intake:q3:other", { text: "Dead batteries" }),
      ],
      {
        moveCursor: () => undefined,
        confirm: async () => true,
        onStep: () => undefined,
        sleep: async () => undefined,
        reducedMotion: true,
        timings: { waitMs: 50 },
      },
      new AbortController().signal,
    );
    await waitFor(() => expect(anchor("btn:intake-next")).toBeEnabled());
    expect(anchor("intake:q1:country")).toHaveValue("NL");
    expect(anchor("intake:q2:vc")).toBeChecked();
    expect(anchor("intake:q3:other")).toHaveValue("Dead batteries");
  });
});
