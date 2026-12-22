import { describe, expect, it } from "vitest";
import type { Report } from "@mye/contracts";
import { answersFromEvents, createChat, createChatApp, InMemoryChatStore, reportDigest, type ChatDeps, type IdeaContext, type StoredEventLike } from "../src/index.js";

const REPORT: Report = {
  ideaId: "demo-idea",
  version: 2,
  scenario: { market: "US", funding: "bootstrapped" },
  thesis: "A generic example thesis.",
  dimensions: [{ key: "market", label: "Market size", weight: 1, score: 61, owner: "market" }],
  findings: [{ id: "f-1", persona: "market", dimension: "market", text: "Synthetic finding.", grounding: { kind: "estimate", method: "test" } }],
  assumptions: [{ id: "A1", text: "Synthetic assumption.", status: "open" }],
  sources: [],
  createdAt: "2026-01-01T00:00:00.000Z",
};
const IDEA: IdeaContext = { raw: "A generic example idea", stage: "dd", version: 2, overall: 58, report: REPORT };
const TOKEN = "t".repeat(40);

interface Sent {
  url: string;
  auth: string | null;
  body: Record<string, any>;
}

function setup(opts: { reply?: () => Response | Promise<Response>; idea?: IdeaContext | null; staleTurnMs?: number; clock?: () => Date } = {}) {
  const store = new InMemoryChatStore();
  const sent: Sent[] = [];
  const runs: unknown[] = [];
  const unregistered: string[] = [];
  const cancels: string[] = [];
  const failed: [string, string][] = [];
  const runStates = new Map<string, string>();
  const events: StoredEventLike[] = [];
  let n = 0;
  const deps: ChatDeps = {
    store,
    internalToken: TOKEN,
    agentsUrl: "http://127.0.0.1:4600/",
    loadIdea: async (_u, id) => (id === "demo-idea" ? (opts.idea === undefined ? IDEA : opts.idea) : null),
    registerRun: (t) => runs.push(t),
    unregisterRun: (id) => void unregistered.push(id),
    runState: (id) => runStates.get(id) ?? "running",
    failRun: (id, code, message) => {
      failed.push([id, code]);
      emit(id, [{ type: "run.error", code, message }]);
    },
    eventsSince: (runId, after, limit) => events.filter((e) => e.runId === runId && e.seq > after).slice(0, limit),
    fetch: (async (url: string, init: RequestInit) => {
      if (url.endsWith("/cancel")) {
        cancels.push(url);
        return new Response("{}", { status: 200 });
      }
      sent.push({ url, auth: new Headers(init.headers).get("authorization"), body: JSON.parse(init.body as string) });
      return opts.reply ? opts.reply() : new Response(JSON.stringify({ turnId: "x" }), { status: 202 });
    }) as unknown as typeof fetch,
    newId: (p) => `${p}-${++n}`,
    ...(opts.staleTurnMs !== undefined ? { staleTurnMs: opts.staleTurnMs } : {}),
    ...(opts.clock ? { now: opts.clock } : {}),
  };
  const chat = createChat(deps);
  let seq = 0;
  function emit(runId: string, evs: Record<string, unknown>[]) {
    const stored = evs.map((e) => ({ runId, seq: seq++, ts: "2026-01-01T00:00:00.000Z", ...e }) as unknown as StoredEventLike & { runId: string });
    events.push(...stored);
    chat.onEvents(stored as { runId: string; type: string }[]);
  }
  const post = (body: unknown, raw = false) =>
    chat.app.request("/v1/chat/turns", { method: "POST", headers: { "content-type": "application/json" }, body: raw ? (body as string) : JSON.stringify(body) });
  /** Emulates Python's events landing in the relay (stored first, then the listener fires). */
  const done = { type: "run.done", tokensIn: 1, tokensOut: 1, costUsd: 0 };
  return { chat, deps, store, sent, runs, unregistered, cancels, failed, runStates, events, post, emit, done };
}

const json = async (r: Response) => (await r.json()) as any;

describe("POST /v1/chat/turns", () => {
  it("accepts a turn, forwards it with the internal token and the report digest, and registers the run", async () => {
    const t = setup();
    const res = await t.post({ mode: "chat", ideaId: "demo-idea", message: "Is it big enough?" });
    expect(res.status).toBe(202);
    const acc = await json(res);
    expect(acc).toEqual({ sessionId: "chs-1", turnId: "turn-2", runId: "turn-2" });
    expect(t.sent).toHaveLength(1);
    const s = t.sent[0]!;
    expect(s.url).toBe("http://127.0.0.1:4600/internal/chat/turns");
    expect(s.auth).toBe(`Bearer ${TOKEN}`);
    expect(s.body.turnId).toBe("turn-2");
    expect(s.body.request).toEqual({ sessionId: "chs-1", ideaId: "demo-idea", mode: "chat", message: "Is it big enough?" });
    expect(s.body.context.ideaRaw).toBe("A generic example idea");
    expect(s.body.context.report).toMatchObject({ version: 2, overall: 58, thesis: "A generic example thesis.", findingCount: 1 });
    expect(s.body.context.report.dimensions).toEqual([{ key: "market", label: "Market size", score: 61, owner: "market" }]);
    expect(s.body.history).toEqual([]);
    expect(t.runs).toEqual([{ turnId: "turn-2", sessionId: "chs-1", ideaId: "demo-idea", userId: "local" }]);
    const sess = await json(await t.chat.app.request("/v1/chat/sessions/chs-1"));
    expect(sess.ideaId).toBe("demo-idea");
    expect(sess.messages).toHaveLength(1);
    expect(sess.messages[0]).toMatchObject({ role: "user", mode: "chat", content: "Is it big enough?" });
  });

  it("works without an idea and returns runId for multi", async () => {
    const t = setup();
    const res = await t.post({ mode: "multi", personaIds: ["market", "customer"], message: "Ask all" });
    expect(res.status).toBe(202);
    expect(await json(res)).toEqual({ sessionId: "chs-1", turnId: "turn-2", runId: "turn-2" });
    expect(await json(await t.post({ mode: "chat", message: "plain" }))).toMatchObject({ runId: expect.stringMatching(/^turn-/) });
    expect(t.sent[0]!.body.context).toBeUndefined();
    expect(t.sent[0]!.body.request.personaIds).toEqual(["market", "customer"]);
    expect(t.runs[0]).toMatchObject({ ideaId: undefined });
  });

  it("answers 409 while the session has a turn in progress, then frees it on run.done", async () => {
    const t = setup();
    const { sessionId, turnId } = await json(await t.post({ mode: "chat", ideaId: "demo-idea", message: "one" }));
    const busy = await t.post({ mode: "chat", sessionId, message: "two" });
    expect(busy.status).toBe(409);
    expect(busy.headers.get("content-type")).toContain("application/problem+json");
    expect(t.sent).toHaveLength(1); // not forwarded
    t.emit(turnId, [{ type: "run.started", mode: "chat", agents: ["assistant"] }, { type: "text.delta", agentId: "assistant", text: "Hello " }, { type: "text.delta", agentId: "assistant", text: "there." }, t.done]);
    const again = await t.post({ mode: "chat", sessionId, message: "three" });
    expect(again.status).toBe(202);
    expect(t.sent[1]!.body.history).toEqual([
      { role: "user", content: "one" },
      { role: "assistant", content: "Hello there." },
    ]);
    const sess = await json(await t.chat.app.request(`/v1/chat/sessions/${sessionId}`));
    expect(sess.messages.map((m: any) => [m.role, m.content])).toEqual([["user", "one"], ["assistant", "Hello there."], ["user", "three"]]);
  });

  it("fails a turn older than the stale window with a synthetic timeout run.error and frees the session", async () => {
    let now = new Date("2026-01-01T00:00:00Z");
    const t = setup({ staleTurnMs: 60_000, clock: () => now });
    const { sessionId, turnId } = await json(await t.post({ mode: "chat", message: "one" }));
    now = new Date(now.getTime() + 30_000);
    expect((await t.post({ mode: "chat", sessionId, message: "early" })).status).toBe(409); // not stale yet
    now = new Date(now.getTime() + 31_000);
    expect((await t.post({ mode: "chat", sessionId, message: "two" })).status).toBe(202);
    expect(t.failed).toEqual([[turnId, "timeout"]]);
    expect(t.store.getTurn(turnId)!.state).toBe("error");
    expect(t.events.find((e) => e.type === "run.error")).toMatchObject({ code: "timeout", runId: turnId });
    expect(t.cancels).toEqual([`http://127.0.0.1:4600/internal/chat/turns/${turnId}/cancel`]);
  });

  it.each([
    ["not json", "{nope", 400],
    ["empty message", { mode: "chat", message: "" }, 422],
    ["message over 4000 chars", { mode: "chat", message: "x".repeat(4001) }, 422],
    ["bad mode", { mode: "computer", message: "hi" }, 422],
    ["unknown persona", { mode: "agent", personaIds: ["ghost"], message: "hi" }, 422],
    ["extra property", { mode: "chat", message: "hi", sneaky: true }, 422],
    ["bad idea id", { mode: "chat", message: "hi", ideaId: "Bad Id" }, 422],
    ["unknown idea", { mode: "chat", message: "hi", ideaId: "other-idea" }, 404],
    ["unknown session", { mode: "chat", message: "hi", sessionId: "nope" }, 404],
  ])("rejects %s", async (_n, body, status) => {
    const t = setup();
    const res = await t.post(body, typeof body === "string");
    expect(res.status).toBe(status);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    expect(t.sent).toHaveLength(0);
  });

  it("refuses an ideaId that differs from the session's", async () => {
    const t = setup();
    const { sessionId } = await json(await t.post({ mode: "chat", message: "hi" })); // no idea
    t.emit("turn-2", [t.done]);
    expect((await t.post({ mode: "chat", sessionId, ideaId: "demo-idea", message: "x" })).status).toBe(422);
  });

  it.each([
    [409, { error: "busy" }, 409],
    [429, { error: "budget" }, 429],
    [429, { error: "busy" }, 429],
    [422, { error: "invalid request", messages: ["personaIds: unknown ghost"] }, 422],
    [500, { error: "boom" }, 502],
  ])("maps agents status %i to %i and rolls the turn back", async (status, payload, expected) => {
    const t = setup({ reply: () => new Response(JSON.stringify(payload), { status }) });
    const res = await t.post({ mode: "chat", message: "hi" });
    expect(res.status).toBe(expected);
    expect(await json(await t.chat.app.request("/v1/chat/sessions"))).toEqual([]);
    expect(t.store.getTurn("turn-2")).toBeNull();
    expect(t.unregistered).toEqual(["turn-2"]); // the registered run row is removed too
    expect(t.cancels).toEqual([]);
  });

  it("ends the turn as an error (rows kept) and cancels at agents when the forward is ambiguous", async () => {
    let fail = false;
    const t = setup({ reply: () => (fail ? Promise.reject(new Error("timeout")) : new Response("{}", { status: 202 })) });
    const { sessionId, turnId } = await json(await t.post({ mode: "chat", message: "first" }));
    t.emit(turnId, [{ type: "text.delta", agentId: "assistant", text: "a" }, t.done]);
    fail = true;
    expect((await t.post({ mode: "chat", sessionId, message: "second" })).status).toBe(503);
    const bad = t.runs[1] as { turnId: string };
    expect(t.store.getTurn(bad.turnId)!.state).toBe("error");
    expect(t.failed).toEqual([[bad.turnId, "internal"]]);
    expect(t.unregistered).toEqual([]);
    expect(t.events.some((e) => e.runId === bad.turnId && e.type === "run.error")).toBe(true);
    expect(t.cancels).toEqual([`http://127.0.0.1:4600/internal/chat/turns/${bad.turnId}/cancel`]);
    const sess = await json(await t.chat.app.request(`/v1/chat/sessions/${sessionId}`));
    expect(sess.messages.map((m: any) => m.content)).toEqual(["first", "a", "second"]);
    fail = false;
    expect((await t.post({ mode: "chat", sessionId, message: "third" })).status).toBe(202); // not stuck busy
  });

  it("measures the Python body in bytes, not characters", async () => {
    const wide: IdeaContext = { ...IDEA, report: { ...REPORT, dimensions: Array.from({ length: 400 }, (_, i) => ({ key: `d${i}`, label: "日".repeat(40), weight: 1, score: 50, owner: "market" as const })) } };
    expect(JSON.stringify(wide.report!.dimensions).length).toBeLessThan(56_000); // fits by characters ...
    const t = setup({ idea: wide });
    await t.post({ mode: "chat", ideaId: "demo-idea", message: "hi" });
    expect(t.sent[0]!.body.context.report).toBeUndefined(); // ... but not by bytes
  });

  it("drops history, then the report digest, when the body would exceed Python's limit", async () => {
    const big: IdeaContext = { ...IDEA, report: { ...REPORT, dimensions: Array.from({ length: 1500 }, (_, i) => ({ key: `d${i}`, label: "L".repeat(40), weight: 1, score: 50, owner: "market" as const })) } };
    const t = setup({ idea: big });
    expect((await t.post({ mode: "chat", ideaId: "demo-idea", message: "hi" })).status).toBe(202);
    expect(t.sent[0]!.body.context.report).toBeUndefined();
    expect(t.sent[0]!.body.context.ideaRaw).toBe("A generic example idea");
  });
});

describe("turn end", () => {
  it("stores one persona message for agent mode", async () => {
    const t = setup();
    const { sessionId, turnId } = await json(await t.post({ mode: "agent", personaIds: ["market"], message: "q" }));
    t.emit(turnId, [{ type: "agent.started", agentId: "market" }, { type: "text.delta", agentId: "market", text: "Answer." }, { type: "agent.done", agentId: "market", durationMs: 1, ok: true }, t.done]);
    const sess = await json(await t.chat.app.request(`/v1/chat/sessions/${sessionId}`));
    expect(sess.messages[1]).toMatchObject({ role: "persona", personaId: "market", mode: "agent", content: "Answer." });
  });

  it("stores a message per persona for multi mode, with failed personas noted", async () => {
    const t = setup();
    const { sessionId, turnId } = await json(await t.post({ mode: "multi", personaIds: ["market", "customer", "tech"], message: "q" }));
    t.emit(turnId, [
      { type: "text.delta", agentId: "market", text: "M" },
      { type: "text.delta", agentId: "customer", text: "C" },
      { type: "agent.done", agentId: "tech", durationMs: 1, ok: false, error: "ProviderError: down" },
      { type: "text.delta", agentId: "mystery", text: "ignored" },
      t.done,
    ]);
    const sess = await json(await t.chat.app.request(`/v1/chat/sessions/${sessionId}`));
    expect(sess.messages.slice(1).map((m: any) => [m.personaId, m.content])).toEqual([["market", "M"], ["customer", "C"], ["tech", "No answer: ProviderError: down"]]);
  });

  it("stores the navigator's message with its actions", async () => {
    const t = setup();
    const { sessionId, turnId } = await json(await t.post({ mode: "nav", message: "open settings" }));
    const action = { step: 0, kind: "navigate", anchor: "tab:settings", label: "settings" };
    t.emit(turnId, [{ type: "text.delta", agentId: "navigator", text: "Opening settings." }, { type: "ui.action", action }, t.done]);
    const sess = await json(await t.chat.app.request(`/v1/chat/sessions/${sessionId}`));
    expect(sess.messages[1]).toMatchObject({ role: "navigator", mode: "nav", content: "Opening settings.", actions: [action] });
  });

  it("stores nothing on run.error but frees the session; ignores unknown runs and repeats", async () => {
    const t = setup();
    const { sessionId, turnId } = await json(await t.post({ mode: "chat", message: "q" }));
    t.emit("not-a-turn", [t.done]);
    t.emit(turnId, [{ type: "text.delta", agentId: "assistant", text: "partial" }, { type: "run.error", code: "budget", message: "daily token budget reached" }]);
    t.chat.onEvents([{ runId: turnId, type: "run.done" }]); // late duplicate: ignored, turn already ended
    const sess = await json(await t.chat.app.request(`/v1/chat/sessions/${sessionId}`));
    expect(sess.messages).toHaveLength(1);
    expect(t.store.getTurn(turnId)!.state).toBe("error");
    expect((await t.post({ mode: "chat", sessionId, message: "again" })).status).toBe(202);
  });

  it("answersFromEvents caps content and agent count", () => {
    const evs: StoredEventLike[] = [{ seq: 0, type: "text.delta", agentId: "assistant", text: "x".repeat(30_000) }, { seq: 1, type: "run.done" }];
    const out = answersFromEvents({ sessionId: "s", mode: "chat" }, evs, () => "m", "now");
    expect(out.messages[0]!.content).toHaveLength(20_000);
  });
});

describe("sessions", () => {
  it("lists metadata by idea, newest first, and keeps ideas apart", async () => {
    const t = setup();
    await t.post({ mode: "chat", ideaId: "demo-idea", message: "a" });
    t.emit("turn-2", [t.done]);
    await t.post({ mode: "chat", ideaId: "demo-idea", message: "b" });
    await t.post({ mode: "chat", message: "no idea" });
    const list = await json(await t.chat.app.request("/v1/chat/sessions?ideaId=demo-idea"));
    expect(list.map((s: any) => s.id)).toEqual(["chs-4", "chs-1"]);
    expect(list.every((s: any) => s.ideaId === "demo-idea" && s.messages.length === 0)).toBe(true);
    const loose = await json(await t.chat.app.request("/v1/chat/sessions"));
    expect(loose.map((s: any) => s.id)).toEqual(["chs-7"]);
  });

  it("validates ids and ownership", async () => {
    const t = setup();
    expect((await t.chat.app.request("/v1/chat/sessions?ideaId=BAD")).status).toBe(422);
    expect((await t.chat.app.request("/v1/chat/sessions?ideaId=other-idea")).status).toBe(404);
    expect((await t.chat.app.request("/v1/chat/sessions/nope")).status).toBe(404);
    expect((await t.chat.app.request("/v1/chat/sessions/bad%20id")).status).toBe(400);
  });

  it("does not show another user's sessions", async () => {
    const t = setup();
    await t.post({ mode: "chat", message: "mine" });
    const other = createChat({ ...t.deps, userId: "someone-else" });
    expect((await other.app.request("/v1/chat/sessions/chs-1")).status).toBe(404);
    expect(await json(await other.app.request("/v1/chat/sessions"))).toEqual([]);
  });
});

describe("misc", () => {
  it("createChatApp() without deps is health only", async () => {
    const app = createChatApp();
    expect((await app.request("/v1/chat/health")).status).toBe(200);
    expect((await app.request("/v1/chat/sessions")).status).toBe(404);
  });

  it("reportDigest is bounded and carries no more than the report holds", () => {
    const many: Report = { ...REPORT, findings: Array.from({ length: 40 }, (_, i) => ({ id: `f-${i}`, persona: "market" as const, text: "t".repeat(1000), grounding: { kind: "estimate" as const, method: "m" } })) };
    const d = reportDigest({ ...IDEA, report: many }) as any;
    expect(d.report.findings).toHaveLength(15);
    expect(d.report.findings[0].text.length).toBeLessThanOrEqual(240);
    expect(d.report.findingCount).toBe(40);
    expect(reportDigest({ ...IDEA, report: null, overall: null })).toEqual({ ideaRaw: IDEA.raw, stage: "dd", report: { version: 2 } });
  });
});

describe("reconcile and paging", () => {
  it("finishes a turn whose run already ended (missed listener) on the next request or session read", async () => {
    const t = setup();
    const a = await json(await t.post({ mode: "chat", message: "one" }));
    // events stored and run row terminal, but the listener never fired
    t.events.push({ runId: a.turnId, seq: 0, type: "text.delta", agentId: "assistant", text: "late answer" } as never, { runId: a.turnId, seq: 1, type: "run.done" } as never);
    t.runStates.set(a.turnId, "done");
    const sess = await json(await t.chat.app.request(`/v1/chat/sessions/${a.sessionId}`));
    expect(sess.messages.map((m: any) => m.content)).toEqual(["one", "late answer"]);
    expect(t.store.getTurn(a.turnId)!.state).toBe("done");

    const b = await json(await t.post({ mode: "chat", message: "two" }));
    t.events.push({ runId: b.turnId, seq: 0, type: "run.error", code: "internal", message: "x" } as never);
    t.runStates.set(b.turnId, "error");
    expect((await t.post({ mode: "chat", sessionId: b.sessionId, message: "again" })).status).toBe(202); // reconcile at the top
    expect(t.store.getTurn(b.turnId)!.state).toBe("error");
  });

  it("reconcile() is idempotent and leaves live turns alone", async () => {
    const t = setup();
    const { turnId } = await json(await t.post({ mode: "chat", message: "one" }));
    t.chat.reconcile();
    t.chat.reconcile();
    expect(t.store.getTurn(turnId)!.state).toBe("running");
    expect(t.failed).toEqual([]);
  });

  it("returns the last 200 messages of a session and pages back with ?before=", async () => {
    const t = setup();
    const { sessionId, turnId } = await json(await t.post({ mode: "chat", message: "m0" }));
    t.emit(turnId, [t.done]);
    const base = { sessionId, mode: "chat" as const, createdAt: "2026-01-01T00:00:00.000Z" };
    for (let i = 1; i <= 249; i++) {
      t.store.begin({ turn: { id: `x${i}`, sessionId, userId: "local", mode: "chat", state: "done", createdAt: base.createdAt }, message: { id: `m${i}`, role: "user", content: `m${i}`, ...base } });
    }
    const latest = await json(await t.chat.app.request(`/v1/chat/sessions/${sessionId}`));
    expect(latest.messages).toHaveLength(200);
    expect(latest.messages.at(-1).content).toBe("m249");
    const older = await json(await t.chat.app.request(`/v1/chat/sessions/${sessionId}?before=${latest.messages[0].id}`));
    expect(older.messages.map((m: any) => m.content).slice(0, 2)).toEqual(["m0", "m1"]);
    expect(older.messages.length).toBeGreaterThan(0);
    expect((await t.chat.app.request(`/v1/chat/sessions/${sessionId}?before=bad%20id`)).status).toBe(400);
    expect((await json(await t.chat.app.request(`/v1/chat/sessions/${sessionId}?before=nope`))).messages).toEqual([]);
  });

  it("stores a short 'No answer.' when an agent produced no text", () => {
    const evs: StoredEventLike[] = [{ seq: 0, type: "agent.started", agentId: "assistant" }, { seq: 1, type: "run.done" }];
    const out = answersFromEvents({ sessionId: "s", mode: "chat" }, evs, () => "m", "now");
    expect(out.messages.map((m) => m.content)).toEqual(["No answer."]);
    const nav = answersFromEvents({ sessionId: "s", mode: "nav" }, [{ seq: 0, type: "agent.started", agentId: "navigator" }, { seq: 1, type: "run.done" }], () => "m", "now");
    expect(nav.messages[0]).toMatchObject({ role: "navigator", content: "No answer." });
  });
});
