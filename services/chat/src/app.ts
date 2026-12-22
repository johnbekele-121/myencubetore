import { Hono } from "hono";
import type { ChatMessage, ChatSession, ChatTurnAccepted, ChatTurnRequest } from "@mye/contracts";
import { reportDigest, type IdeaContext } from "./context.js";
import { answersFromEvents, type StoredEventLike } from "./finalize.js";
import type { ChatStore, SessionRec } from "./store.js";
import { checkTurnRequest } from "./validate.js";

const SESSION_ID = /^[A-Za-z0-9_.:-]{1,64}$/;
const IDEA_ID = /^[a-z0-9-]{3,64}$/;
/** A turn running longer than this is considered dead (Python restarted); the session is free again. */
export const STALE_TURN_MS = 15 * 60_000;
const HISTORY_MESSAGES = 12;
const HISTORY_CHARS = 2000;
const PYTHON_BODY_SOFT_LIMIT = 56_000;
const EVENT_PAGE = 500;
const MAX_EVENT_PAGES = 50;

export interface ChatDeps {
  store: ChatStore;
  internalToken: string | undefined;
  /** Base URL of the Python agents server. */
  agentsUrl: string;
  /** The idea (with its latest report) when the user owns it, else null. */
  loadIdea(userId: string, ideaId: string): Promise<IdeaContext | null>;
  /** Registers the turn as a run of kind "chat" so the relay accepts, owns and serves its events. */
  registerRun(turn: { turnId: string; sessionId: string; ideaId: string | undefined; userId: string }): void;
  /** Stored events of a run after `afterSeq`, ascending (the relay's replay log). */
  eventsSince(runId: string, afterSeq: number, limit: number): StoredEventLike[];
  userId?: string;
  fetch?: typeof fetch;
  now?: () => Date;
  newId?: (prefix: string) => string;
  staleTurnMs?: number;
}

export interface Chat {
  app: Hono;
  /** Feed every batch of newly stored run events here (EventRelay listener). Ends turns on run.done/run.error. */
  onEvents(events: readonly { runId: string; type: string }[]): void;
}

/** RFC 9457 problem+json (same shape as the relay's). */
function problem(status: number, title: string, extra: Record<string, unknown> = {}): Response {
  return new Response(JSON.stringify({ type: "about:blank", title, status, ...extra }), { status, headers: { "content-type": "application/problem+json" } });
}

/** Health only; the real chat routes need deps (see createChat). */
export function createChatApp(deps?: ChatDeps) {
  if (deps) return createChat(deps).app;
  const app = new Hono();
  app.get("/v1/chat/health", (c) => c.json({ ok: true }));
  return app;
}

export function createChat(deps: ChatDeps): Chat {
  const app = new Hono();
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? ((p: string) => `${p}-${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`);
  const userId = deps.userId ?? process.env.MYE_USER_ID ?? "local";
  const staleMs = deps.staleTurnMs ?? STALE_TURN_MS;

  app.get("/v1/chat/health", (c) => c.json({ ok: true }));

  /* ---------- POST /v1/chat/turns ---------- */
  app.post("/v1/chat/turns", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return problem(400, "body must be JSON");
    }
    const v = checkTurnRequest(body);
    if (!v.ok) return problem(422, "invalid chat turn", { violations: v.violations });
    const req: ChatTurnRequest = v.value;

    let session: SessionRec | null = null;
    if (req.sessionId !== undefined) {
      session = deps.store.getSession(userId, req.sessionId);
      if (!session) return problem(404, "session not found");
      if (req.ideaId !== undefined && req.ideaId !== session.ideaId) return problem(422, "ideaId does not match the session's idea");
    }
    const ideaId = session ? session.ideaId : req.ideaId;
    let idea: IdeaContext | null = null;
    if (ideaId !== undefined) {
      idea = await deps.loadIdea(userId, ideaId);
      if (!idea) return problem(404, "idea not found");
    }

    // From here to `begin` nothing awaits, so the busy check and the insert cannot interleave.
    if (session && deps.store.runningTurn(session.id, new Date(now().getTime() - staleMs).toISOString())) {
      return problem(409, "this session already has a turn in progress");
    }
    const createdAt = now().toISOString();
    const fresh: SessionRec | undefined = session ? undefined : { id: newId("chs"), userId, ...(ideaId !== undefined ? { ideaId } : {}), createdAt };
    const sessionId = (session ?? fresh)!.id;
    const history = session ? deps.store.messages(sessionId, HISTORY_MESSAGES).map(toHistory) : [];
    const turnId = newId("turn");
    deps.store.begin({
      ...(fresh ? { session: fresh } : {}),
      turn: { id: turnId, sessionId, userId, mode: req.mode, state: "running", createdAt },
      message: { id: newId("msg"), sessionId, role: "user", mode: req.mode, content: req.message, createdAt },
    });
    deps.registerRun({ turnId, sessionId, ideaId, userId });

    const forward = {
      turnId,
      request: { sessionId, ...(ideaId !== undefined ? { ideaId } : {}), mode: req.mode, ...(req.personaIds ? { personaIds: req.personaIds } : {}), message: req.message },
      ...(idea ? { context: reportDigest(idea) } : {}),
      history,
    };
    const rollback = () => deps.store.rollback(turnId, fresh !== undefined);
    const r = await toAgents(forward);
    if (!r) {
      rollback();
      return problem(503, "agents unavailable");
    }
    if (r.status !== 202 && r.status !== 200) {
      rollback();
      let detail: unknown;
      try {
        detail = await r.json();
      } catch {
        detail = undefined;
      }
      const msgs = (detail as { messages?: unknown } | undefined)?.messages;
      const extra = Array.isArray(msgs) ? { violations: msgs.filter((m): m is string => typeof m === "string").slice(0, 10) } : {};
      if (r.status === 409) return problem(409, "this session already has a turn in progress", extra);
      if (r.status === 429) return problem(429, (detail as { error?: string } | undefined)?.error === "budget" ? "daily token budget reached" : "too many chat turns in progress", extra);
      if (r.status === 422) return problem(422, "invalid chat turn", extra);
      return problem(502, "agents rejected the turn");
    }
    const accepted: ChatTurnAccepted = { sessionId, turnId, ...(req.mode === "multi" ? { runId: turnId } : {}) };
    return c.json(accepted, 202);
  });

  /* ---------- sessions ---------- */
  app.get("/v1/chat/sessions", async (c) => {
    const ideaId = c.req.query("ideaId");
    if (ideaId !== undefined) {
      if (!IDEA_ID.test(ideaId)) return problem(422, "ideaId must match ^[a-z0-9-]{3,64}$");
      if (!(await deps.loadIdea(userId, ideaId))) return problem(404, "idea not found");
    }
    // Metadata only: messages come from GET /v1/chat/sessions/:id.
    const out: ChatSession[] = deps.store.listSessions(userId, ideaId, 50).map((s) => toSession(s, []));
    return c.json(out);
  });

  app.get("/v1/chat/sessions/:id", (c) => {
    const id = c.req.param("id");
    if (!SESSION_ID.test(id)) return problem(400, "invalid session id");
    const s = deps.store.getSession(userId, id);
    if (!s) return problem(404, "session not found");
    return c.json(toSession(s, deps.store.messages(id, 1000)));
  });

  /* ---------- turn end ---------- */
  function onEvents(events: readonly { runId: string; type: string }[]) {
    for (const e of events) {
      if (e.type !== "run.done" && e.type !== "run.error") continue;
      try {
        finalize(e.runId);
      } catch (err) {
        console.warn(JSON.stringify({ level: "warn", msg: "chat turn finalize failed", err: (err as Error).message }));
      }
    }
  }

  function finalize(turnId: string) {
    const turn = deps.store.getTurn(turnId);
    if (!turn || turn.state !== "running") return;
    const events: StoredEventLike[] = [];
    let after = -1;
    for (let page = 0; page < MAX_EVENT_PAGES; page++) {
      const rows = deps.eventsSince(turnId, after, EVENT_PAGE);
      events.push(...rows);
      if (rows.length < EVENT_PAGE) break;
      after = rows[rows.length - 1]!.seq;
    }
    const { state, messages } = answersFromEvents(turn, events, () => newId("msg"), now().toISOString());
    deps.store.finish(turnId, state, messages);
  }

  async function toAgents(payload: unknown): Promise<Response | null> {
    let text = JSON.stringify(payload);
    if (text.length > PYTHON_BODY_SOFT_LIMIT) {
      const p = payload as { history?: unknown; context?: { report?: unknown } };
      p.history = [];
      text = JSON.stringify(p);
      if (text.length > PYTHON_BODY_SOFT_LIMIT && p.context) {
        p.context.report = undefined;
        text = JSON.stringify(p);
      }
    }
    const headers = new Headers({ "content-type": "application/json" });
    if (deps.internalToken) headers.set("authorization", `Bearer ${deps.internalToken}`);
    try {
      return await doFetch(`${deps.agentsUrl.replace(/\/$/, "")}/internal/chat/turns`, { method: "POST", headers, body: text, signal: AbortSignal.timeout(30_000) });
    } catch {
      return null;
    }
  }

  return { app, onEvents };
}

function toHistory(m: ChatMessage): { role: "user" | "assistant"; content: string } {
  const label = m.role === "persona" && m.personaId ? `${m.personaId}: ` : "";
  return { role: m.role === "user" ? "user" : "assistant", content: `${label}${m.content}`.slice(0, HISTORY_CHARS) };
}

function toSession(s: SessionRec, messages: ChatMessage[]): ChatSession {
  return { id: s.id, ...(s.ideaId !== undefined ? { ideaId: s.ideaId } : {}), createdAt: s.createdAt, messages };
}
