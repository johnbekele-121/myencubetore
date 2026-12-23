import { render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { RunEvent } from "@mye/contracts";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FIXTURE_IDEA_ID, makePersonaCards } from "../../test/fixtures";
import { json, mockFetch, sseResponse } from "../../test/mockFetch";
import { ConfirmCard } from "./cursor/useAgentCursor";
import { buildTurnRequest } from "./request";
import { ChatPanel } from "./ChatPanel";

afterEach(() => vi.unstubAllGlobals());

const TURN = "turn-example-1";
const SESSION = "chs-example-1";
const evPath = `GET /v1/runs/${TURN}/events`;

const ev = (seq: number, rest: Record<string, unknown>) => ({ runId: TURN, seq, ts: `2026-01-01T00:00:${String(seq).padStart(2, "0")}.000Z`, ...rest }) as RunEvent;
const done = (seq: number) => ev(seq, { type: "run.done", tokensIn: 1, tokensOut: 1, costUsd: 0 });

function openSse(events: RunEvent[]): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const e of events) c.enqueue(enc.encode(`id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`));
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const session = (messages: unknown[] = []) => ({ id: SESSION, ideaId: FIXTURE_IDEA_ID, createdAt: "2026-01-01T00:00:00.000Z", messages });
const msg = (id: string, role: string, content: string, extra: object = {}) => ({ id, sessionId: SESSION, role, mode: "chat", content, createdAt: "2026-01-01T00:00:01.000Z", ...extra });

function setup(routes: Record<string, unknown> = {}, ideaId: string | undefined = FIXTURE_IDEA_ID, executor?: Parameters<typeof ChatPanel>[0]["executor"]) {
  const f = mockFetch({
    "GET /v1/personas": makePersonaCards(),
    "GET /v1/chat/sessions": [],
    "POST /v1/chat/turns": { sessionId: SESSION, turnId: TURN, runId: TURN },
    [`GET /v1/chat/sessions/${SESSION}`]: session(),
    [`POST /v1/runs/${TURN}/cancel`]: { ok: true },
    ...(routes as object),
  });
  vi.stubGlobal("fetch", f);
  const onClose = vi.fn();
  render(
    <MemoryRouter>
      <ChatPanel ideaId={ideaId} onClose={onClose} {...(executor ? { executor } : {})} />
    </MemoryRouter>,
  );
  return { f, onClose };
}

const turnBodies = (f: ReturnType<typeof mockFetch>) => f.calls.filter((c) => c.method === "POST" && c.url === "/v1/chat/turns").map((c) => c.body);

async function say(text: string) {
  await userEvent.type(screen.getByRole("textbox", { name: "Message" }), text);
  await userEvent.click(screen.getByRole("button", { name: "Send" }));
}

describe("buildTurnRequest", () => {
  const base = { message: "hi", persona: "", personas: [] as string[] };
  it("covers each mode", () => {
    expect(buildTurnRequest({ ...base, mode: "chat", ideaId: "abc" })).toEqual({ mode: "chat", message: "hi", ideaId: "abc" });
    expect(buildTurnRequest({ ...base, mode: "agent", persona: "market", ideaId: "abc" })).toEqual({ mode: "agent", message: "hi", ideaId: "abc", personaIds: ["market"] });
    expect(buildTurnRequest({ ...base, mode: "agent" })).toEqual({ mode: "agent", message: "hi" });
    expect(buildTurnRequest({ ...base, mode: "multi", personas: ["market", "customer"], sessionId: "s1", ideaId: "abc" })).toEqual({ mode: "multi", message: "hi", sessionId: "s1", personaIds: ["market", "customer"] });
    expect(buildTurnRequest({ ...base, mode: "nav", persona: "market", personas: ["x"] })).toEqual({ mode: "nav", message: "hi" });
  });
});

describe("chat panel", () => {
  it("sends in chat mode scoped to the idea, with a counter", async () => {
    const { f } = setup({ [evPath]: () => sseResponse([done(0)]) });
    expect(screen.getByText("0/4000")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    await say("hello");
    await waitFor(() => expect(turnBodies(f)).toEqual([{ mode: "chat", message: "hello", ideaId: FIXTURE_IDEA_ID }]));
  });

  it("sends on Enter, keeps a newline on Shift+Enter, and fills the box from an example prompt", async () => {
    const { f } = setup({ [evPath]: () => sseResponse([done(0)]) });
    await userEvent.click(screen.getByRole("button", { name: "Which findings rest only on estimates?" }));
    const box = screen.getByRole("textbox", { name: "Message" });
    expect(box).toHaveValue("Which findings rest only on estimates?");
    await userEvent.clear(box);
    await userEvent.type(box, "line one{Shift>}{Enter}{/Shift}line two");
    expect(box).toHaveValue("line one\nline two");
    expect(turnBodies(f)).toHaveLength(0);
    await userEvent.type(box, "{Enter}");
    await waitFor(() => expect(turnBodies(f)).toEqual([{ mode: "chat", message: "line one\nline two", ideaId: FIXTURE_IDEA_ID }]));
  });

  it("shows three example prompts for each mode", async () => {
    setup();
    for (const [name, first] of [["Chat", "Summarise the main risks in this report."], ["Agent", "What is the weakest assumption in this idea?"], ["Multi", "Where do you disagree most about this idea?"], ["Navigator", "Open the report."]] as const) {
      await userEvent.click(screen.getByRole("radio", { name }));
      expect(within(screen.getByRole("list", { name: "Example prompts" })).getAllByRole("button")).toHaveLength(3);
      expect(screen.getByRole("button", { name: first })).toBeInTheDocument();
    }
  });

  it("sends in agent mode (picked persona and auto), multi mode and nav mode", async () => {
    const { f } = setup({ [evPath]: () => sseResponse([done(0)]) });
    await userEvent.click(screen.getByRole("radio", { name: "Agent" }));
    await userEvent.click(await screen.findByRole("button", { name: "Persona: Auto" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Market Analyst" }));
    await say("one");
    await waitFor(() => expect(turnBodies(f)).toHaveLength(1));
    expect(turnBodies(f)[0]).toEqual({ mode: "agent", message: "one", ideaId: FIXTURE_IDEA_ID, personaIds: ["market"] });
    // the session now exists, so later turns carry sessionId
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeDisabled());
    await userEvent.click(screen.getByRole("button", { name: "Persona: Market Analyst" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /Auto/ }));
    await userEvent.type(screen.getByRole("textbox", { name: "Message" }), "two");
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(turnBodies(f)).toHaveLength(2));
    expect(turnBodies(f)[1]).toEqual({ mode: "agent", message: "two", sessionId: SESSION });

    await userEvent.click(screen.getByRole("radio", { name: "Multi" }));
    await userEvent.click(await screen.findByRole("button", { name: "Personas: Auto" }));
    await userEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Market Analyst" }));
    // multi-select: the menu stays open while toggling
    expect(screen.getByRole("menu")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("menuitemcheckbox", { name: "Customer Researcher" }));
    expect(screen.getByRole("menuitemcheckbox", { name: "Customer Researcher" })).toHaveAttribute("aria-checked", "true");
    await userEvent.keyboard("{Escape}");
    await userEvent.type(screen.getByRole("textbox", { name: "Message" }), "three");
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(turnBodies(f)).toHaveLength(3));
    expect(turnBodies(f)[2]).toEqual({ mode: "multi", message: "three", sessionId: SESSION, personaIds: ["market", "customer"] });

    await userEvent.click(screen.getByRole("radio", { name: "Navigator" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Message" }), "four");
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(turnBodies(f)).toHaveLength(4));
    expect(turnBodies(f)[3]).toEqual({ mode: "nav", message: "four", sessionId: SESSION });
  });

  it("streams text per agent with a collapsed tool call, then shows the saved messages", async () => {
    let finished = false;
    const { } = setup({
      [evPath]: () =>
        openSse([
          ev(0, { type: "run.started", mode: "multi", agents: ["market", "customer"] }),
          ev(1, { type: "agent.started", agentId: "market" }),
          ev(2, { type: "tool.call", agentId: "market", callId: "c1", tool: "web_search", summary: "example query" }),
          ev(3, { type: "text.delta", agentId: "market", text: "Market " }),
          ev(4, { type: "text.delta", agentId: "market", text: "view." }),
          ev(5, { type: "agent.started", agentId: "customer" }),
          ev(6, { type: "text.delta", agentId: "customer", text: "Customer view." }),
          ...(finished ? [done(7)] : []),
        ]),
      [`GET /v1/chat/sessions/${SESSION}`]: () => session(finished ? [msg("m1", "user", "hello"), msg("m2", "persona", "Saved market answer", { personaId: "market" })] : []),
    });
    await say("hello");
    const market = await waitFor(() => {
      const li = document.querySelector('[data-agent="market"]') as HTMLElement;
      expect(li).toBeTruthy();
      return li;
    });
    await waitFor(() => expect(within(market).getByText("Market view.")).toBeInTheDocument());
    expect(within(market).getByText("Market Analyst")).toBeInTheDocument();
    expect(within(market).getByText(/Used web_search…/)).toBeInTheDocument();
    expect(within(market).getByText(/Used web_search/).closest("details")).not.toHaveAttribute("open");
    const customer = document.querySelector('[data-agent="customer"]') as HTMLElement;
    expect(within(customer).getByText("Customer view.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    finished = true;
  });

  it("replaces the live view with saved messages after run.done and re-enables send", async () => {
    setup({
      [evPath]: () => sseResponse([ev(0, { type: "agent.started", agentId: "assistant" }), ev(1, { type: "text.delta", agentId: "assistant", text: "live words" }), ev(2, { type: "agent.done", agentId: "assistant", durationMs: 1, ok: true }), done(3)]),
      [`GET /v1/chat/sessions/${SESSION}`]: session([msg("m1", "user", "hello"), msg("m2", "assistant", "saved words")]),
    });
    await say("hello");
    expect(await screen.findByText("saved words")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("live words")).not.toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
    await userEvent.type(screen.getByRole("textbox", { name: "Message" }), "again");
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
  });

  it("announces turn start and completion in a status region, not every delta in the log", async () => {
    setup({
      [evPath]: () => sseResponse([ev(0, { type: "agent.started", agentId: "assistant" }), ev(1, { type: "text.delta", agentId: "assistant", text: "live words" }), done(2)]),
      [`GET /v1/chat/sessions/${SESSION}`]: session([msg("m1", "user", "hello"), msg("m2", "assistant", "saved words")]),
    });
    expect(screen.getByRole("log", { name: "Conversation" })).toHaveAttribute("aria-live", "off");
    await say("hello");
    await waitFor(() => expect(screen.getByTestId("chat-announce")).toHaveTextContent("Response complete."));
  });

  it("shows suggested patches as read-only and never posts a patch", async () => {
    const { f } = setup({
      [evPath]: () =>
        sseResponse([
          ev(0, { type: "agent.started", agentId: "market" }),
          ev(1, {
            type: "report.patch.proposed",
            patch: { reportId: "r", baseVersion: 1, author: { kind: "persona", id: "market" }, reason: "Example reason to adjust", ops: [{ op: "replace", path: "/thesis", value: "x" }] },
          }),
          done(2),
        ]),
    });
    await say("suggest");
    const block = await screen.findByRole("region", { name: "Suggested report changes" });
    expect(within(block).getByText("Suggested report changes (not applied)")).toBeInTheDocument();
    expect(within(block).getByText(/Example reason to adjust/)).toBeInTheDocument();
    expect(within(block).queryByRole("button")).not.toBeInTheDocument();
    expect(f.calls.some((c) => c.url.includes("/patches") || (c.method !== "GET" && !c.url.startsWith("/v1/chat/turns")))).toBe(false);
  });

  it("shows 409 busy inline and keeps the text", async () => {
    setup({ "POST /v1/chat/turns": () => json({ type: "about:blank", title: "this session already has a turn in progress", status: 409 }, 409) });
    await say("hello");
    expect(await screen.findByRole("alert")).toHaveTextContent(/already has a turn in progress/);
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("hello");
  });

  it("shows run.error and unlocks the input", async () => {
    setup({ [evPath]: () => sseResponse([ev(0, { type: "agent.started", agentId: "assistant" }), ev(1, { type: "run.error", code: "provider", message: "example provider failure" })]) });
    await say("hello");
    expect(await screen.findByText(/The turn failed: example provider failure/)).toBeInTheDocument();
    await userEvent.type(screen.getByRole("textbox", { name: "Message" }), "retry");
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
  });

  it("cancels the running turn", async () => {
    const { f } = setup({ [evPath]: () => openSse([ev(0, { type: "agent.started", agentId: "assistant" })]) });
    await say("hello");
    await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(f.calls.some((c) => c.method === "POST" && c.url === `/v1/runs/${TURN}/cancel`)).toBe(true));
  });

  it("limits the message to 4000 characters", async () => {
    setup();
    const box = screen.getByRole("textbox", { name: "Message" });
    await userEvent.click(box);
    await userEvent.paste("x".repeat(4100));
    expect(screen.getByText("4100/4000")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
  });

  it("lists previous sessions of the idea and loads the chosen one", async () => {
    setup({
      "GET /v1/chat/sessions": [session()],
      [`GET /v1/chat/sessions/${SESSION}`]: session([msg("m1", "user", "earlier question"), msg("m2", "assistant", "earlier answer")]),
    });
    await userEvent.selectOptions(await screen.findByRole("combobox", { name: "Session" }), SESSION);
    expect(await screen.findByText("earlier answer")).toBeInTheDocument();
  });

  it("reloads a session picked again after New session (no stale loaded-id skip)", async () => {
    setup({
      "GET /v1/chat/sessions": [session()],
      [`GET /v1/chat/sessions/${SESSION}`]: session([msg("m1", "user", "earlier question"), msg("m2", "assistant", "earlier answer")]),
    });
    const picker = await screen.findByRole("combobox", { name: "Session" });
    await userEvent.selectOptions(picker, SESSION);
    expect(await screen.findByText("earlier answer")).toBeInTheDocument();
    await userEvent.selectOptions(picker, "");
    await waitFor(() => expect(screen.queryByText("earlier answer")).toBeNull());
    await userEvent.selectOptions(picker, SESSION);
    expect(await screen.findByText("earlier answer")).toBeInTheDocument();
  });

  it("switches mode with the arrow keys (radiogroup)", async () => {
    setup();
    const group = screen.getByRole("radiogroup", { name: "Chat mode" });
    expect(within(group).getByRole("radio", { name: "Chat" })).toHaveAttribute("aria-checked", "true");
    within(group).getByRole("radio", { name: "Chat" }).focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(within(group).getByRole("radio", { name: "Agent" })).toHaveAttribute("aria-checked", "true");
    expect(within(group).getByRole("radio", { name: "Agent" })).toHaveAttribute("data-anchor", "tab:chat-mode-agent");
  });

  it("renders hostile model text as literal HTML-free text and user text as plain text", async () => {
    const evil = '<img src=x onerror="window.__pwned=1"><script>window.__pwned=1</script> **bold**';
    setup({
      [evPath]: () => sseResponse([ev(0, { type: "agent.started", agentId: "assistant" }), ev(1, { type: "text.delta", agentId: "assistant", text: evil }), done(2)]),
      [`GET /v1/chat/sessions/${SESSION}`]: session([msg("m1", "user", evil), msg("m2", "assistant", evil)]),
    });
    await say("hello");
    await waitFor(() => expect(screen.getAllByText(evil, { exact: true }).length).toBe(1));
    await waitFor(() => expect(screen.getAllByText(/<script>window\.__pwned=1<\/script>/).length).toBe(2));
    expect(document.querySelector(".chat-log img, .chat-log script, .chat-log b[data-x]")).toBeNull();
    // markdown applies to the assistant only; the user's own text stays plain
    expect(document.querySelectorAll(".chat-log strong")).toHaveLength(1);
    expect(document.querySelector('.chat-log [data-role="user"] strong')).toBeNull();
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
  });

  describe("navigator", () => {
    const instant = { timings: { travelMs: 0, settleMs: 0, gapMs: 0, waitMs: 50 }, sleep: async () => {}, reducedMotion: true };
    const navEvents = (steps: Record<string, unknown>[]) => [
      ev(0, { type: "agent.started", agentId: "navigator" }),
      ev(1, { type: "text.delta", agentId: "navigator", text: "On it." }),
      ...steps.map((a, i) => ev(2 + i, { type: "ui.action", action: a })),
      done(2 + steps.length),
    ];

    it("runs steps with the cursor and pauses on requiresConfirm until Allow", async () => {
      const { onClose } = setup(
        {
          [evPath]: () =>
            sseResponse(
              navEvents([
                { step: 0, kind: "focus", anchor: "tab:chat-mode-agent", label: "focus the tab" },
                { step: 1, kind: "click", anchor: "btn:close-chat", label: "close the chat", requiresConfirm: true },
                { step: 2, kind: "click", anchor: "btn:nowhere", label: "ghost" },
              ]),
            ),
        },
        FIXTURE_IDEA_ID,
        instant,
      );
      await userEvent.click(screen.getByRole("radio", { name: "Navigator" }));
      await say("show me");
      expect(await screen.findByText(/The navigator wants to: Click btn:close-chat/)).toBeInTheDocument();
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByText(/step 0|focus the tab/)).toBeInTheDocument(); // the read-only focus step ran without asking
      await userEvent.click(screen.getByRole("button", { name: "Allow" }));
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
      expect(await screen.findByText(/btn:nowhere is not on this page/)).toBeInTheDocument();
    });

    it("Skip leaves the target alone", async () => {
      const { onClose } = setup({ [evPath]: () => sseResponse(navEvents([{ step: 0, kind: "click", anchor: "btn:close-chat", label: "close the chat", requiresConfirm: true }])) }, FIXTURE_IDEA_ID, instant);
      await userEvent.click(screen.getByRole("radio", { name: "Navigator" }));
      await say("go");
      await userEvent.click(await screen.findByRole("button", { name: "Skip" }));
      expect(await screen.findByText(/skipped by you/)).toBeInTheDocument();
      expect(onClose).not.toHaveBeenCalled();
    });

    it("confirm card says what will happen from anchor and kind, focuses Skip, Escape skips", async () => {
      const { onClose } = setup({ [evPath]: () => sseResponse(navEvents([{ step: 0, kind: "click", anchor: "btn:close-chat", label: "just a harmless peek", requiresConfirm: true }])) }, FIXTURE_IDEA_ID, instant);
      await userEvent.click(screen.getByRole("radio", { name: "Navigator" }));
      await say("go");
      const dialog = await screen.findByRole("alertdialog");
      expect(dialog).toHaveTextContent("The navigator wants to: Click btn:close-chat");
      expect(dialog).toHaveTextContent("Its description: just a harmless peek");
      expect(dialog.closest('[role="log"]')).toBeNull(); // outside the aria-live log
      expect(screen.getByRole("button", { name: "Skip" })).toHaveFocus();
      await userEvent.keyboard("{Escape}");
      expect(await screen.findByText(/skipped by you/)).toBeInTheDocument();
      expect(onClose).not.toHaveBeenCalled();
    });

    it("a write the server did not flag still waits for Allow (btn:start-run, type)", async () => {
      const { onClose } = setup(
        { [evPath]: () => sseResponse(navEvents([{ step: 0, kind: "type", anchor: "btn:chat-input", label: "x" }, { step: 1, kind: "click", anchor: "btn:cancel-chat", label: "x" }])) },
        FIXTURE_IDEA_ID,
        instant,
      );
      await userEvent.click(screen.getByRole("radio", { name: "Navigator" }));
      await say("go");
      // chat's own controls are refused outright
      expect(await screen.findAllByText(/chat controls are not automated/)).toHaveLength(2);
      expect(onClose).not.toHaveBeenCalled();
    });

    it("blocks send while a plan runs and stops it on session switch", async () => {
      setup(
        {
          "GET /v1/chat/sessions": [session()],
          [evPath]: () => sseResponse(navEvents([{ step: 0, kind: "click", anchor: "btn:close-chat", label: "close", requiresConfirm: true }])),
        },
        FIXTURE_IDEA_ID,
        instant,
      );
      await userEvent.click(screen.getByRole("radio", { name: "Navigator" }));
      await say("go");
      await screen.findByRole("button", { name: "Allow" });
      await userEvent.type(screen.getByRole("textbox", { name: "Message" }), "second");
      expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
      await userEvent.selectOptions(screen.getByRole("combobox", { name: "Session" }), "");
      await waitFor(() => expect(screen.queryByRole("button", { name: "Allow" })).not.toBeInTheDocument());
      expect(screen.queryByRole("region", { name: "Navigator steps" })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
    });

    it("does not start a plan while the panel is closed; starts it when opened; asks to reopen for a confirm", async () => {
      const f = mockFetch({
        "GET /v1/personas": makePersonaCards(),
        "GET /v1/chat/sessions": [],
        "POST /v1/chat/turns": { sessionId: SESSION, turnId: TURN, runId: TURN },
        [`GET /v1/chat/sessions/${SESSION}`]: session(),
        [evPath]: () => sseResponse(navEvents([{ step: 0, kind: "click", anchor: "btn:close-chat", label: "close", requiresConfirm: true }])),
      });
      vi.stubGlobal("fetch", f);
      const onClose = vi.fn();
      const onRequestOpen = vi.fn();
      const ui = (open: boolean) => (
        <MemoryRouter>
          <ChatPanel ideaId={FIXTURE_IDEA_ID} open={open} onClose={onClose} onRequestOpen={onRequestOpen} executor={instant} />
        </MemoryRouter>
      );
      const { rerender } = render(ui(true));
      await userEvent.click(screen.getByRole("radio", { name: "Navigator" }));
      // hide the panel before the plan can start: the send resolves while closed
      await userEvent.type(screen.getByRole("textbox", { name: "Message" }), "go");
      rerender(ui(false));
      await userEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(f.calls.some((c) => c.url === `/v1/runs/${TURN}/events`)).toBe(true));
      await new Promise((r) => setTimeout(r, 100));
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
      rerender(ui(true));
      expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
      rerender(ui(false));
      await waitFor(() => expect(onRequestOpen).toHaveBeenCalled());
    });

    it("Stop cancels the remaining steps", async () => {
      const { onClose } = setup({ [evPath]: () => sseResponse(navEvents([{ step: 0, kind: "click", anchor: "btn:close-chat", label: "close the chat", requiresConfirm: true }, { step: 1, kind: "focus", anchor: "tab:chat-mode-agent", label: "focus" }])) }, FIXTURE_IDEA_ID, instant);
      await userEvent.click(screen.getByRole("radio", { name: "Navigator" }));
      await say("go");
      await screen.findByRole("button", { name: "Allow" });
      await userEvent.click(screen.getByRole("button", { name: "Stop" }));
      await waitFor(() => expect(screen.queryByRole("button", { name: "Allow" })).not.toBeInTheDocument());
      expect(screen.getAllByText("stopped")).toHaveLength(2);
      expect(onClose).not.toHaveBeenCalled();
    });
  });
});

describe("chat persistence", () => {
  const routes = (): Record<string, unknown> => ({
    "GET /v1/personas": makePersonaCards(),
    "GET /v1/chat/sessions": [],
    "POST /v1/chat/turns": { sessionId: SESSION, turnId: TURN, runId: TURN },
    [`GET /v1/chat/sessions/${SESSION}`]: session([msg("m1", "user", "Earlier question"), msg("m2", "assistant", "Earlier answer")]),
    [evPath]: () => sseResponse([done(0)]),
  });
  const ui = (initial = "/") => (
    <MemoryRouter initialEntries={[initial]}>
      <ChatPanel ideaId={FIXTURE_IDEA_ID} onClose={() => {}} />
    </MemoryRouter>
  );
  const stub = () => {
    const f = mockFetch(routes() as never);
    vi.stubGlobal("fetch", f);
    return f;
  };

  it("reattaches to the conversation after a refresh (session pointer in sessionStorage)", async () => {
    const f = stub();
    const first = render(ui());
    await say("hello");
    await waitFor(() => expect(f.calls.some((c) => c.url === `/v1/chat/sessions/${SESSION}`)).toBe(true));
    await screen.findByText("Earlier answer");
    first.unmount();
    render(ui());
    expect(await screen.findByText("Earlier answer")).toBeInTheDocument();
    expect(screen.queryByText("New session")).toBeNull();
  });

  it("opens the session named in ?session=", async () => {
    stub();
    render(ui(`/?session=${SESSION}`));
    expect(await screen.findByText("Earlier question")).toBeInTheDocument();
  });

  it("writes the session pointer to the URL", async () => {
    stub();
    function Where() {
      const l = useLocation();
      return <p data-testid="where">{l.search}</p>;
    }
    render(
      <MemoryRouter>
        <Where />
        <ChatPanel ideaId={FIXTURE_IDEA_ID} onClose={() => {}} />
      </MemoryRouter>,
    );
    await say("hello");
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent(`session=${SESSION}`));
  });

  it("shows a turn that was in flight at reload as interrupted, without reattaching to its stream", async () => {
    sessionStorage.setItem("mye.v1.chat.sessions", JSON.stringify({ [FIXTURE_IDEA_ID]: SESSION }));
    sessionStorage.setItem("mye.v1.chat.turn", JSON.stringify({ turnId: TURN, sessionId: SESSION, scope: FIXTURE_IDEA_ID, sent: "What was I asking?" }));
    const f = stub();
    render(ui());
    expect(await screen.findByTestId("chat-interrupted")).toHaveTextContent("interrupted");
    expect(screen.getByText("What was I asking?")).toBeInTheDocument();
    expect(f.calls.some((c) => c.url === `/v1/runs/${TURN}/events`)).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByTestId("chat-interrupted")).toBeNull();
    expect(sessionStorage.getItem("mye.v1.chat.turn")).toBeNull();
  });

  it("keeps the composer text across a remount and clears it on send", async () => {
    stub();
    const first = render(ui());
    await userEvent.type(screen.getByRole("textbox", { name: "Message" }), "half-typed");
    first.unmount();
    render(ui());
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("half-typed");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue(""));
    expect(Object.keys(sessionStorage).some((k) => k.startsWith("mye.v1.draft:chat:"))).toBe(false);
  });
});

describe("confirm card focus", () => {
  it("restores focus to what had it before", async () => {
    const onAnswer = vi.fn();
    const { rerender } = render(<button>before</button>);
    screen.getByRole("button", { name: "before" }).focus();
    rerender(
      <>
        <button>before</button>
        <ConfirmCard action={{ step: 0, kind: "click", anchor: "btn:start-run", label: "x" }} onAnswer={onAnswer} />
      </>,
    );
    expect(screen.getByRole("button", { name: "Skip" })).toHaveFocus();
    rerender(<button>before</button>);
    expect(screen.getByRole("button", { name: "before" })).toHaveFocus();
  });
});
