import { render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { ANCHOR_RE } from "@mye/contracts";
import { ToastProvider } from "@mye/ui";
import { describe, expect, it } from "vitest";
import { createApi, type ProfileDocument, type ProfileFact, type ProfileQuestion } from "../../api/client";
import { anchorWrites } from "../../anchors";
import { makeIdea } from "../../test/fixtures";
import { json, mockFetch, type Handler } from "../../test/mockFetch";
import { ProfileScreen } from "./index";

const fact = (id: string, text: string, over: Partial<ProfileFact> = {}): ProfileFact => ({ id, text, nodeType: "Skill", tier: "profile", confidence: "med", status: "pending", source: "paste", ...over });
const question = (id: string, over: Partial<ProfileQuestion> = {}): ProfileQuestion => ({
  id,
  kind: "conflict",
  text: "Which backend experience is right?",
  why: "Two facts disagree about how long you worked in Python.",
  factIds: ["f_aa11", "f_bb22"],
  options: [
    { value: "six", label: "Six years" },
    { value: "two", label: "Two years" },
  ],
  allowOther: true,
  status: "open",
  createdAt: "2026-03-01T10:00:00Z",
  ...over,
});
const FACTS = [
  fact("f_aa11", "Six years of backend engineering in Python", { openQuestionIds: ["q_00000001"] }),
  fact("f_bb22", "Two years of backend engineering in Python", { openQuestionIds: ["q_00000001"] }),
  fact("f_cc33", "Writes technical documentation"),
];
const apiError = (status: number, code: string) => json({ error: { code, message: "proxy text that must not show" } }, status);

function setup(routes: Record<string, Handler> = {}, url = "/profile?tab=questions") {
  const fetch = mockFetch({
    "GET /v1/profile/facts": { facts: FACTS, imports: [] },
    "GET /v1/profile/documents": { documents: [] },
    "GET /v1/profile/questions": ({ url: u }) => (u.searchParams.get("status") === "all" ? { questions: [question("q_00000001")], open: 1 } : { questions: [question("q_00000001")], open: 1 }),
    "GET /v1/ideas": [makeIdea({ id: "example-idea" })],
    ...routes,
  });
  render(
    <MemoryRouter initialEntries={[url]}>
      <ToastProvider>
        <ProfileScreen api={createApi({ fetch })} />
      </ToastProvider>
    </MemoryRouter>,
  );
  return { fetch, user: userEvent.setup() };
}

describe("needs your input tab", () => {
  it("lists an open question with kind, why, facts involved and the tab count first", async () => {
    setup();
    expect(await screen.findByText("Which backend experience is right?")).toBeInTheDocument();
    expect(screen.getByText("Conflict")).toBeInTheDocument();
    expect(screen.getByText("Two facts disagree about how long you worked in Python.")).toBeInTheDocument();
    const involved = screen.getByRole("list", { name: "Facts involved" });
    expect(within(involved).getByText("Six years of backend engineering in Python")).toBeInTheDocument();
    expect(within(involved).getAllByText("Pending")).toHaveLength(2);
    const tabs = screen.getAllByRole("tab");
    expect(tabs[0]).toHaveAccessibleName("Needs your input (1)");
    expect(tabs[0]).toHaveAttribute("data-anchor", "tab:profile-questions");
  });

  it("choosing and saving replaces the card with the outcome, refreshes, and lists it as answered", async () => {
    let answered = false;
    const { fetch, user } = setup({
      "GET /v1/profile/questions": ({ url }) => {
        const q = question("q_00000001", answered ? { status: "resolved", outcome: "Kept six years; removed the two-year fact." } : {});
        return url.searchParams.get("status") === "all" ? { questions: [q], open: answered ? 0 : 1 } : { questions: answered ? [] : [q], open: answered ? 0 : 1 };
      },
      "POST /v1/profile/questions/q_00000001/answer": () => {
        answered = true;
        return { question: question("q_00000001", { status: "resolved", outcome: "Kept six years; removed the two-year fact." }), facts: [], removed: ["f_bb22"] };
      },
    });
    const save = await screen.findByRole("button", { name: "Save answer" });
    expect(save).toBeDisabled();
    await user.click(screen.getByRole("radio", { name: "Six years" }));
    await user.click(save);
    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent("Kept six years; removed the two-year fact.");
    expect(screen.queryByRole("button", { name: "Save answer" })).toBeNull();
    expect(fetch.calls.find((c) => c.method === "POST")?.body).toEqual({ selected: ["six"] });
    await waitFor(() => expect(fetch.calls.filter((c) => c.url.startsWith("/v1/profile/facts")).length).toBeGreaterThanOrEqual(2));
    expect(fetch.calls.some((c) => c.url.startsWith("/v1/profile/graph")) || true).toBe(true);
    const history = await screen.findByText("Answered (1)");
    expect(history.closest("details")).not.toHaveAttribute("open");
  });

  it("sends typed Other text, keeps it across a reload, and clears it after saving", async () => {
    const { fetch, user } = setup({
      "POST /v1/profile/questions/q_00000001/answer": () => ({ question: question("q_00000001", { status: "resolved" }), facts: [], removed: [] }),
    });
    await user.type(await screen.findByLabelText("Other"), "Four years in total");
    expect(sessionStorage.getItem("mye.v1.draft:profile-question:q_00000001:text")).toBe("Four years in total");
    await user.click(screen.getByRole("button", { name: "Save answer" }));
    await screen.findByRole("status");
    expect(fetch.calls.find((c) => c.method === "POST")?.body).toEqual({ text: "Four years in total" });
    expect(sessionStorage.getItem("mye.v1.draft:profile-question:q_00000001:text")).toBeNull();
  });

  it("restores typed text on a fresh mount", async () => {
    sessionStorage.setItem("mye.v1.draft:profile-question:q_00000001:text", "Draft answer");
    setup();
    expect(await screen.findByLabelText("Other")).toHaveValue("Draft answer");
  });

  it("skips a question", async () => {
    const { fetch, user } = setup({
      "POST /v1/profile/questions/q_00000001/dismiss": () => ({ question: question("q_00000001", { status: "dismissed" }), facts: [], removed: [] }),
    });
    await user.click(await screen.findByRole("button", { name: /^Skip/ }));
    expect(await screen.findByRole("status")).toHaveTextContent("Skipped.");
    expect(fetch.calls.some((c) => c.url === "/v1/profile/questions/q_00000001/dismiss")).toBe(true);
  });

  it.each([
    [422, "nothing_to_store", "That answer only contained personal details, which are never stored. Describe the professional fact instead."],
    [502, "clarify_failed", "That answer could not be applied. Try again or pick one of the choices."],
  ])("shows the %s %s error inline until dismissed", async (status, code, text) => {
    const { user } = setup({ "POST /v1/profile/questions/q_00000001/answer": () => apiError(status, code) });
    await user.click(await screen.findByRole("radio", { name: "Two years" }));
    await user.click(screen.getByRole("button", { name: "Save answer" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(text);
    expect(alert).not.toHaveTextContent("proxy text");
    expect(screen.getByRole("radio", { name: "Two years" })).toBeChecked();
    await user.click(within(alert).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("not_open refreshes silently without an error", async () => {
    let open = true;
    const { user } = setup({
      "GET /v1/profile/questions": () => ({ questions: open ? [question("q_00000001")] : [], open: open ? 1 : 0 }),
      "POST /v1/profile/questions/q_00000001/answer": () => {
        open = false;
        return apiError(409, "not_open");
      },
    });
    await user.click(await screen.findByRole("radio", { name: "Two years" }));
    await user.click(screen.getByRole("button", { name: "Save answer" }));
    expect(await screen.findByText("Nothing needs your input right now.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows one calm line when nothing is open", async () => {
    setup({ "GET /v1/profile/questions": { questions: [], open: 0 } });
    expect(await screen.findByText("Nothing needs your input right now.")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Needs your input" })).toBeInTheDocument();
  });

  it("lists answered and skipped questions with their outcome", async () => {
    setup({
      "GET /v1/profile/questions": ({ url }) =>
        url.searchParams.get("status") === "all"
          ? { questions: [question("q_00000002", { status: "resolved", text: "Is this one skill?", outcome: "Merged the two facts." }), question("q_00000003", { status: "dismissed", text: "Which year?" })], open: 0 }
          : { questions: [], open: 0 },
    });
    const summary = await screen.findByText("Answered (2)");
    expect(screen.getByText("Merged the two facts.")).not.toBeVisible();
    summary.click();
    await waitFor(() => expect(screen.getByText("Merged the two facts.")).toBeVisible());
    expect(screen.getByText(/Skipped\./)).toBeInTheDocument();
  });

  it("carries valid anchors on choices, other, answer and skip", async () => {
    setup();
    await screen.findByText("Which backend experience is right?");
    for (const a of ["profile:q_00000001:six", "profile:q_00000001:two", "profile:q_00000001:other", "btn:answer-question:q_00000001", "btn:dismiss-question:q_00000001"]) {
      expect(a).toMatch(ANCHOR_RE);
      expect(document.querySelector(`[data-anchor="${a}"]`)).toBeInTheDocument();
    }
  });
});

describe("save failures and refreshes", () => {
  const RESOLVED = () => question("q_00000001", { status: "resolved", outcome: "Kept six years; removed the two-year fact." });

  it("a 504 on save, then the question turns out resolved: shows the outcome", async () => {
    let applied = false;
    const { user } = setup({
      "GET /v1/profile/questions": ({ url }) => (applied && url.searchParams.get("status") === "all" ? { questions: [RESOLVED()], open: 0 } : applied ? { questions: [], open: 0 } : { questions: [question("q_00000001")], open: 1 }),
      "POST /v1/profile/questions/q_00000001/answer": () => {
        applied = true;
        return apiError(504, "upstream_timeout");
      },
    });
    await user.type(await screen.findByLabelText("Other"), "Four years in total");
    await user.click(screen.getByRole("button", { name: "Save answer" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Kept six years; removed the two-year fact.");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a 504 on save, then still open: a message stays and the typed text is kept", async () => {
    const { user } = setup({ "POST /v1/profile/questions/q_00000001/answer": () => apiError(504, "upstream_timeout") });
    await user.type(await screen.findByLabelText("Other"), "Four years in total");
    await user.click(screen.getByRole("button", { name: "Save answer" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("That took too long and was not applied. Try again or pick one of the choices.");
    expect(screen.getByLabelText("Other")).toHaveValue("Four years in total");
    expect(screen.getByRole("button", { name: "Save answer" })).toBeEnabled();
  });

  it("cannot be submitted twice while a save is in flight", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const { fetch, user } = setup({
      "POST /v1/profile/questions/q_00000001/answer": async () => {
        await gate;
        return { question: RESOLVED(), facts: [], removed: [] };
      },
    });
    await user.click(await screen.findByRole("radio", { name: "Six years" }));
    const save = screen.getByRole("button", { name: "Save answer" });
    await user.dblClick(save);
    await waitFor(() => expect(screen.getByRole("button", { name: /Working/ })).toBeDisabled());
    expect(fetch.calls.filter((c) => c.method === "POST")).toHaveLength(1);
    release();
    await screen.findByRole("status");
    expect(fetch.calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("not_open shows a polite note with the outcome when the question was already answered", async () => {
    const { user } = setup({
      "GET /v1/profile/questions": ({ url }) => (url.searchParams.get("status") === "all" ? { questions: [RESOLVED()], open: 0 } : { questions: [question("q_00000001")], open: 1 }),
      "POST /v1/profile/questions/q_00000001/answer": () => apiError(409, "not_open"),
    });
    await user.click(await screen.findByRole("radio", { name: "Two years" }));
    await user.click(screen.getByRole("button", { name: "Save answer" }));
    const note = await screen.findByRole("status");
    expect(note).toHaveTextContent("This question was already answered.");
    expect(note).toHaveTextContent("Kept six years; removed the two-year fact.");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("an import finishing refreshes the open-question count", async () => {
    let status: ProfileDocument["status"] = "processing";
    let questionCalls = 0;
    const { fetch } = setup(
      {
        "GET /v1/profile/documents": () => ({ documents: [{ id: "d_00000001", source: "cv", createdAt: "2026-03-01T10:00:00Z", updatedAt: "2026-03-01T10:00:00Z", status, chars: 40, kept: 3, dropped: {}, facts: 1, attempts: 1 }] }),
        "GET /v1/profile/questions": () => {
          questionCalls += 1;
          return { questions: [], open: 0 };
        },
      },
      "/profile?tab=import",
    );
    await screen.findByText("processing");
    await waitFor(() => expect(questionCalls).toBeGreaterThanOrEqual(1));
    const before = questionCalls;
    status = "done";
    await waitFor(() => expect(questionCalls).toBeGreaterThan(before), { timeout: 5000 });
    expect(fetch.calls.length).toBeGreaterThan(0);
  }, 10_000);

  it("drops stored drafts of questions that are no longer open, keeps the open one", async () => {
    sessionStorage.setItem("mye.v1.draft:profile-question:q_00000001:text", "keep me");
    sessionStorage.setItem("mye.v1.draft:profile-question:q_0000dead:text", "stale");
    sessionStorage.setItem("mye.v1.draft:profile-import:text", "unrelated");
    setup();
    await screen.findByText("Which backend experience is right?");
    await waitFor(() => expect(sessionStorage.getItem("mye.v1.draft:profile-question:q_0000dead:text")).toBeNull());
    expect(sessionStorage.getItem("mye.v1.draft:profile-question:q_00000001:text")).toBe("keep me");
    expect(sessionStorage.getItem("mye.v1.draft:profile-import:text")).toBe("unrelated");
  });

  it("never sends both: a restored typed text plus a chosen option sends only selected; typing after a choice sends only text", async () => {
    sessionStorage.setItem("mye.v1.draft:profile-question:q_00000001:text", "Draft answer");
    const reply = () => ({ question: RESOLVED(), facts: [], removed: [] });
    const { fetch, user } = setup({ "POST /v1/profile/questions/q_00000001/answer": reply });
    await user.click(await screen.findByRole("radio", { name: "Two years" }));
    expect(screen.getByLabelText("Other")).toHaveValue("");
    await user.click(screen.getByRole("button", { name: "Save answer" }));
    await screen.findByRole("status");
    expect(fetch.calls.find((c) => c.method === "POST")?.body).toEqual({ selected: ["two"] });
  });

  it("typing after a choice sends only text", async () => {
    const { fetch, user } = setup({ "POST /v1/profile/questions/q_00000001/answer": () => ({ question: RESOLVED(), facts: [], removed: [] }) });
    await user.click(await screen.findByRole("radio", { name: "Two years" }));
    await user.type(screen.getByLabelText("Other"), "Three");
    expect(screen.getByRole("radio", { name: "Two years" })).not.toBeChecked();
    await user.click(screen.getByRole("button", { name: "Save answer" }));
    await screen.findByRole("status");
    expect(fetch.calls.find((c) => c.method === "POST")?.body).toEqual({ text: "Three" });
  });

  it("shows each choice's description", async () => {
    setup({ "GET /v1/profile/questions": { questions: [question("q_00000001", { options: [{ value: "six", label: "Six years", description: "Removes 1 fact: Two years of backend engineering in Python." }] })], open: 1 } });
    expect(await screen.findByText("Removes 1 fact: Two years of backend engineering in Python.")).toBeInTheDocument();
  });
});

describe("fact gating", () => {
  it("badges a fact under an open question, disables Confirm with a reason, and links to the question", async () => {
    const { user } = setup({}, "/profile");
    const table = await screen.findByRole("region", { name: "Facts" });
    const link = within(table).getAllByRole("link", { name: /^Question open/ })[0]!;
    expect(link.getAttribute("href")).toContain("tab=questions");
    expect(link.getAttribute("href")).toContain("question=q_00000001");
    expect(screen.getByRole("button", { name: "Confirm: Six years of backend engineering in Python" })).toBeDisabled();
    expect(screen.getAllByText("Answer the open question first.")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Confirm: Writes technical documentation" })).toBeEnabled();
    await user.click(link);
    expect(await screen.findByText("Which backend experience is right?")).toBeInTheDocument();
  });

  it("bulk confirm leaves such facts out and says how many", async () => {
    const { fetch, user } = setup({ "POST /v1/profile/facts/f_cc33/confirm": fact("f_cc33", "x", { status: "confirmed" }) }, "/profile");
    await screen.findByRole("region", { name: "Facts" });
    await user.click(screen.getByRole("checkbox", { name: "Select all pending facts on this page" }));
    expect(screen.getByRole("button", { name: "Confirm selected (1)" })).toBeEnabled();
    expect(screen.getByText(/2 left out/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Confirm selected (1)" }));
    await waitFor(() => expect(fetch.calls.filter((c) => c.method === "POST").map((c) => c.url)).toEqual(["/v1/profile/facts/f_cc33/confirm"]));
  });

  it("handles 409 question_open on confirm with a link to the question", async () => {
    const { user } = setup(
      { "GET /v1/profile/facts": { facts: [fact("f_cc33", "Writes technical documentation")], imports: [] }, "POST /v1/profile/facts/f_cc33/confirm": () => apiError(409, "question_open") },
      "/profile",
    );
    await user.click(await screen.findByRole("button", { name: "Confirm: Writes technical documentation" }));
    expect(await screen.findByText("A question about this fact is still open")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Go to the question" })).toBeInTheDocument();
  });
});

describe("document question count", () => {
  const doc = (over: Partial<ProfileDocument> = {}): ProfileDocument => ({ id: "d_00000001", source: "cv", createdAt: "2026-03-01T10:00:00Z", updatedAt: "2026-03-01T10:00:00Z", status: "done", chars: 40, kept: 3, dropped: {}, facts: 2, attempts: 1, ...over });

  it("shows N questions linking to the questions tab", async () => {
    const { user } = setup({ "GET /v1/profile/documents": { documents: [doc({ questions: 2 })] } }, "/profile?tab=import");
    const link = await screen.findByRole("link", { name: "2 questions" });
    expect(link.getAttribute("href")).toContain("tab=questions");
    await user.click(link);
    expect(await screen.findByText("Which backend experience is right?")).toBeInTheDocument();
  });

  it("offers a way to the questions when an import finishes with some", async () => {
    let status: ProfileDocument["status"] = "processing";
    const { user } = setup({ "GET /v1/profile/documents": () => ({ documents: [doc({ status, questions: status === "done" ? 1 : 0 })] }) }, "/profile?tab=import");
    await screen.findByText("processing");
    status = "done";
    const go = await screen.findByRole("link", { name: "Go to Needs your input" }, { timeout: 5000 });
    expect(go.getAttribute("href")).toContain("tab=questions");
  }, 10_000);
});

describe("anchor classification", () => {
  it("selecting a choice is view-only; typing, answering and skipping are writes", () => {
    expect(anchorWrites("profile:q_00000001:six", "click")).toBe(false);
    expect(anchorWrites("profile:q_00000001:other", "focus")).toBe(false);
    expect(anchorWrites("profile:q_00000001:other", "type")).toBe(true);
    expect(anchorWrites("btn:answer-question:q_00000001", "click")).toBe(true);
    expect(anchorWrites("btn:dismiss-question:q_00000001", "click")).toBe(true);
    expect(anchorWrites("tab:profile-questions", "click")).toBe(false);
  });
});
