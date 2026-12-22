import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MIGRATIONS, migrate } from "../src/db/migrations.js";
import type { ChatMessage } from "@mye/contracts";
import { SqliteChatStore } from "../src/chat-store.js";
import { SqliteRepo } from "../src/repo-sqlite.js";
import { createServer } from "../src/server.js";
import { fakeEngine, report1 } from "./fixtures.js";

const TOKEN = "fake-token-0000000000000000000000000000";
const TS = "2026-12-22T00:00:00.000Z";
const HOST = { host: "127.0.0.1:4500" };
const JSON_H = { ...HOST, "content-type": "application/json" };
const INTERNAL = { ...JSON_H, authorization: `Bearer ${TOKEN}` };

let repo: SqliteRepo;
let closers: { close: () => void }[] = [];
beforeEach(() => {
  repo = new SqliteRepo(":memory:");
});
afterEach(() => {
  for (const c of closers.splice(0)) c.close();
  repo.close();
});

interface Forwarded {
  auth: string | null;
  body: any;
}

function boot(pythonStatus = 202, onFetch?: (url: string) => Response | Promise<Response> | undefined) {
  const forwarded: Forwarded[] = [];
  const cancels: string[] = [];
  const fetchFake = (async (url: string, init: RequestInit) => {
    const custom = onFetch?.(url);
    if (custom) return custom;
    if (url.endsWith("/cancel")) {
      cancels.push(url);
      return new Response(JSON.stringify({ cancelled: true }), { status: 200 });
    }
    if (url.endsWith("/internal/chat/turns")) {
      forwarded.push({ auth: new Headers(init.headers).get("authorization"), body: JSON.parse(init.body as string) });
      return new Response(JSON.stringify({ turnId: "x" }), { status: pythonStatus });
    }
    return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
  }) as unknown as typeof fetch;
  const s = createServer({ repo, engine: fakeEngine, internalToken: TOKEN, agentsUrl: "http://127.0.0.1:4600", webDist: "/nonexistent-dir-xyz", heartbeatMs: 20, port: 4500, fetch: fetchFake });
  closers.push(s.relay);
  const call = (path: string, init: RequestInit = {}) => s.app.request(path, { headers: JSON_H, ...init });
  const turn = (body: unknown) => call("/v1/chat/turns", { method: "POST", body: JSON.stringify(body) });
  const events = (evs: unknown[]) => call("/internal/events", { method: "POST", headers: INTERNAL, body: JSON.stringify({ events: evs }) });
  return { s, forwarded, cancels, call, turn, events };
}

const ev = (runId: string, seq: number, type: string, extra: Record<string, unknown> = {}) => ({ runId, seq, ts: TS, type, ...extra });
const done = (runId: string, seq: number) => ev(runId, seq, "run.done", { tokensIn: 1, tokensOut: 2, costUsd: 0 });

async function seedIdea() {
  await repo.createIdea({ id: "shiftplate", userId: "local", raw: "Surplus canteen food for night staff", stage: "dd", currentVersion: 0, createdAt: TS });
  await repo.appendVersion("local", "shiftplate", { report: report1, summary: { version: 1, author: "system:pipeline", reason: "Initial report", overall: 6.1, createdAt: TS } });
}

describe("chat over the real server", () => {
  it("runs a turn end to end: forward with context, stream via the run SSE, store the answer on run.done", async () => {
    await seedIdea();
    const t = boot();
    const res = await t.turn({ mode: "chat", ideaId: "shiftplate", message: "How risky is regulation?" });
    expect(res.status).toBe(202);
    const { sessionId, turnId } = (await res.json()) as { sessionId: string; turnId: string };

    expect(t.forwarded).toHaveLength(1);
    expect(t.forwarded[0]!.auth).toBe(`Bearer ${TOKEN}`);
    expect(t.forwarded[0]!.body.context).toMatchObject({ ideaRaw: "Surplus canteen food for night staff", report: { version: 1, overall: 6.1, thesis: report1.thesis } });
    expect(t.forwarded[0]!.body.context.report.dimensions[0]).toMatchObject({ key: "competition", score: 6.5 });

    // the turn id is accepted by the relay before any event exists, and is not a run of the idea
    expect(repo.getRun(turnId)).toMatchObject({ state: "queued", ideaId: "shiftplate", status: { kind: "chat" } });

    const stored = await t.events([ev(turnId, 0, "run.started", { mode: "chat", agents: ["assistant"] }), ev(turnId, 1, "text.delta", { agentId: "assistant", text: "Moderate; " }), ev(turnId, 2, "text.delta", { agentId: "assistant", text: "see A4." }), done(turnId, 3)]);
    expect(stored.status).toBe(200);

    const session = (await (await t.call(`/v1/chat/sessions/${sessionId}`)).json()) as { ideaId: string; messages: ChatMessage[] };
    expect(session.ideaId).toBe("shiftplate");
    expect(session.messages.map((m) => [m.role, m.mode, m.content])).toEqual([
      ["user", "chat", "How risky is regulation?"],
      ["assistant", "chat", "Moderate; see A4."],
    ]);

    const sse = await t.call(`/v1/runs/${turnId}/events`);
    expect(sse.status).toBe(200);
    const text = await sse.text();
    expect([...text.matchAll(/^event: (.*)$/gm)].map((m) => m[1])).toEqual(["run.started", "text.delta", "text.delta", "run.done"]);

    const list = (await (await t.call("/v1/runs?ideaId=shiftplate")).json()) as unknown[];
    expect(list).toEqual([]); // chat turns are not runs of the idea
    const status = (await (await t.call(`/v1/runs/${turnId}`)).json()) as Record<string, unknown>;
    expect(status).toMatchObject({ runId: turnId, state: "done" });
    expect(status).not.toHaveProperty("kind");
    expect(status).not.toHaveProperty("sessionId");
  });

  it("keeps real runs listed next to chat turns", async () => {
    await seedIdea();
    const t = boot();
    repo.putRun({ id: "run-1", ideaId: "shiftplate", userId: "local", state: "done", status: {}, createdAt: TS, updatedAt: TS });
    await t.turn({ mode: "chat", ideaId: "shiftplate", message: "hi" });
    const list = (await (await t.call("/v1/runs?ideaId=shiftplate")).json()) as { runId: string }[];
    expect(list.map((r) => r.runId)).toEqual(["run-1"]);
  });

  it("answers 409 for a busy session and 404 for an unknown idea", async () => {
    await seedIdea();
    const t = boot();
    const { sessionId } = (await (await t.turn({ mode: "chat", ideaId: "shiftplate", message: "one" })).json()) as { sessionId: string };
    expect((await t.turn({ mode: "chat", sessionId, message: "two" })).status).toBe(409);
    expect((await t.turn({ mode: "chat", ideaId: "ghost-idea", message: "x" })).status).toBe(404);
    const sessions = (await (await t.call("/v1/chat/sessions?ideaId=shiftplate")).json()) as { id: string }[];
    expect(sessions.map((s) => s.id)).toEqual([sessionId]);
  });

  it("rolls back when Python refuses the turn", async () => {
    const t = boot(429);
    expect((await t.turn({ mode: "chat", message: "x" })).status).toBe(429);
    expect(await (await t.call("/v1/chat/sessions")).json()).toEqual([]);
  });

  it("applies the local guard and body limits to chat routes", async () => {
    const t = boot();
    const body = JSON.stringify({ mode: "chat", message: "x" });
    expect((await t.s.app.request("/v1/chat/turns", { method: "POST", headers: { host: "evil.example", "content-type": "application/json" }, body })).status).toBe(421);
    expect((await t.s.app.request("/v1/chat/turns", { method: "POST", headers: { host: HOST.host, "content-type": "text/plain" }, body })).status).toBe(415);
    expect((await t.s.app.request("/v1/chat/turns", { method: "POST", headers: { ...JSON_H, origin: "https://evil.example" }, body })).status).toBe(403);
    expect((await t.call("/v1/chat/turns", { method: "POST", body: JSON.stringify({ mode: "chat", message: "x".repeat(300_000) }) })).status).toBe(413);
    expect(t.forwarded).toHaveLength(0);
  });

  it("never lets a turn's events be written after it finished", async () => {
    const t = boot();
    const { turnId } = (await (await t.turn({ mode: "chat", message: "x" })).json()) as { turnId: string };
    await t.events([done(turnId, 0)]);
    expect((await t.events([ev(turnId, 1, "text.delta", { agentId: "assistant", text: "late" })])).status).toBe(409);
  });
});

describe("chat lifecycle on the real server", () => {
  it("a definite rejection removes the run row too", async () => {
    const t = boot(409);
    expect((await t.turn({ mode: "chat", message: "x" })).status).toBe(409);
    expect(repo.db.prepare("SELECT count(*) AS c FROM runs").get()).toEqual({ c: 0 });
  });

  it("an ambiguous forward ends the turn with a run.error on its stream and cancels at agents", async () => {
    const t = boot(202, (url) => (url.endsWith("/internal/chat/turns") ? Promise.reject(new Error("timeout")) : undefined));
    const res = await t.turn({ mode: "chat", message: "x" });
    expect(res.status).toBe(503);
    const turnId = (repo.db.prepare("SELECT id FROM chat_turns").get() as { id: string }).id;
    expect(repo.getRun(turnId)).toMatchObject({ state: "error" });
    const sse = await (await t.call(`/v1/runs/${turnId}/events`)).text();
    expect(sse).toContain("event: run.error");
    expect(repo.db.prepare("SELECT state FROM chat_turns WHERE id = ?").get(turnId)).toEqual({ state: "error" });
    await new Promise((r) => setTimeout(r, 10));
    expect(t.cancels).toEqual([`http://127.0.0.1:4600/internal/chat/turns/${turnId}/cancel`]);
    expect(repo.db.prepare("SELECT count(*) AS c FROM chat_messages").get()).toEqual({ c: 1 }); // the user's message stays
  });

  it("routes POST /v1/runs/:id/cancel for a chat turn to the chat cancel endpoint", async () => {
    const t = boot();
    const { turnId } = (await (await t.turn({ mode: "chat", message: "x" })).json()) as { turnId: string };
    const r = await t.call(`/v1/runs/${turnId}/cancel`, { method: "POST" });
    expect(r.status).toBe(200);
    expect(t.cancels).toEqual([`http://127.0.0.1:4600/internal/chat/turns/${turnId}/cancel`]);
  });

  it("reconciles at server start: a running turn whose run already ended is finished", async () => {
    const store = new SqliteChatStore(repo.db);
    store.begin({ session: { id: "s1", userId: "local", createdAt: TS }, turn: { id: "turn-old", sessionId: "s1", userId: "local", mode: "chat", state: "running", createdAt: TS }, message: { id: "m1", sessionId: "s1", role: "user", mode: "chat", content: "q", createdAt: TS } });
    repo.putRun({ id: "turn-old", ideaId: "none", userId: "local", state: "done", status: { kind: "chat" }, createdAt: TS, updatedAt: TS });
    repo.appendEvents("turn-old", [
      { seq: 0, ts: TS, type: "text.delta", agentId: "assistant", text: "answer from before the restart" },
      { seq: 1, ts: TS, type: "run.done" },
    ]);
    boot();
    expect(store.getTurn("turn-old")?.state).toBe("done");
    expect(store.messages("s1", 10).map((m) => m.content)).toEqual(["q", "answer from before the restart"]);
  });
});

describe("chat migration", () => {
  const chatTables = (db: Database.Database) =>
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'chat_%' ORDER BY name").all() as { name: string }[]).map((r) => r.name);

  it("creates the chat tables on a fresh database and is idempotent", () => {
    const db = new Database(":memory:");
    migrate(db);
    migrate(db);
    expect(chatTables(db)).toEqual(["chat_messages", "chat_sessions", "chat_turns"]);
    db.close();
  });

  it("applies cleanly on a database that already has the chat tables (renumbered or merged migrations)", () => {
    const db = new Database(":memory:");
    const chatDdl = MIGRATIONS.find((m) => m.includes("chat_sessions"))!;
    expect(chatDdl).toBeDefined();
    db.exec(chatDdl); // tables exist, schema_migrations does not know about them
    db.prepare("INSERT INTO chat_sessions (id, user_id, created_at) VALUES ('s', 'u', 'now')").run();
    expect(() => migrate(db)).not.toThrow();
    expect(db.prepare("SELECT count(*) AS c FROM chat_sessions").get()).toEqual({ c: 1 });
    db.close();
  });
});

describe("SqliteChatStore", () => {
  const msg = (id: string, sessionId: string, role: ChatMessage["role"], extra: Partial<ChatMessage> = {}): ChatMessage => ({ id, sessionId, role, mode: "chat", content: id, createdAt: TS, ...extra });
  const session = { id: "s1", userId: "u1", createdAt: TS };
  const turn = (id: string, sessionId = "s1") => ({ id, sessionId, userId: "u1", mode: "chat" as const, state: "running" as const, createdAt: TS });

  it("round-trips sessions, messages (with actions and persona ids) and turn state", () => {
    const store = new SqliteChatStore(repo.db);
    store.begin({ session: { ...session, ideaId: "idea-one" }, turn: turn("t1"), message: msg("m1", "s1", "user") });
    expect(store.getSession("u1", "s1")).toEqual({ ...session, ideaId: "idea-one" });
    expect(store.getSession("u2", "s1")).toBeNull();
    expect(store.runningTurn("s1")?.id).toBe("t1");
    expect(store.runningTurns().map((t) => t.id)).toEqual(["t1"]);
    expect(store.runningTurns("other")).toEqual([]);
    const action = { step: 0, kind: "navigate" as const, anchor: "tab:chat", label: "chat" };
    expect(store.finish("t1", "done", [msg("m2", "s1", "persona", { personaId: "market" }), msg("m3", "s1", "navigator", { mode: "nav", actions: [action] })])).toBe(true);
    expect(store.finish("t1", "done", [msg("m4", "s1", "assistant")])).toBe(false);
    expect(store.getTurn("t1")?.state).toBe("done");
    const all = store.messages("s1", 10);
    expect(all.map((m) => m.id)).toEqual(["m1", "m2", "m3"]);
    expect(all[1]).toMatchObject({ role: "persona", personaId: "market" });
    expect(all[2]!.actions).toEqual([action]);
    expect(store.messages("s1", 2).map((m) => m.id)).toEqual(["m2", "m3"]);
    expect(store.messages("s1", 10, "m3").map((m) => m.id)).toEqual(["m1", "m2"]);
    expect(store.messages("s1", 1, "m3").map((m) => m.id)).toEqual(["m2"]);
    expect(store.messages("s1", 10, "missing")).toEqual([]);
    expect(store.runningTurn("s1")).toBeNull();
  });

  it("lists by idea or without one, newest first, per user", () => {
    const store = new SqliteChatStore(repo.db);
    store.begin({ session: { id: "a", userId: "u1", ideaId: "idea-one", createdAt: TS }, turn: turn("ta", "a"), message: msg("ma", "a", "user") });
    store.begin({ session: { id: "b", userId: "u1", ideaId: "idea-one", createdAt: TS }, turn: turn("tb", "b"), message: msg("mb", "b", "user") });
    store.begin({ session: { id: "c", userId: "u1", createdAt: TS }, turn: turn("tc", "c"), message: msg("mc", "c", "user") });
    expect(store.listSessions("u1", "idea-one", 10).map((s) => s.id)).toEqual(["b", "a"]);
    expect(store.listSessions("u1", undefined, 10).map((s) => s.id)).toEqual(["c"]);
    expect(store.listSessions("u2", "idea-one", 10)).toEqual([]);
  });

  it("rollback removes the turn and its message, and the session only when asked", () => {
    const store = new SqliteChatStore(repo.db);
    store.begin({ session, turn: turn("t1"), message: msg("m1", "s1", "user") });
    expect(store.finish("t1", "done", [])).toBe(true);
    store.begin({ turn: turn("t2"), message: msg("m2", "s1", "user") });
    store.rollback("t2", false);
    expect(store.messages("s1", 10).map((m) => m.id)).toEqual(["m1"]);
    expect(store.getTurn("t2")).toBeNull();
    store.rollback("t1", true);
    expect(store.getSession("u1", "s1")).toBeNull();
    store.rollback("missing", true); // no-op
  });
});
