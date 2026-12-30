import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import type { RunStartRequest } from "@mye/contracts";
import { validateEventBatchShape } from "@mye/events/validate";
import { isInternal, LOCAL_USER_ID } from "../auth.js";
import { checkRunCreate } from "../validate.js";
import type { SqliteRepo } from "../repo-sqlite.js";
import { EventValidationError, RunEventCapError, RunTerminalError, type EventRelay } from "./relay.js";

export const MAX_EVENT_BODY_BYTES = 2 * 1024 * 1024;
export const MAX_SSE_SUBSCRIBERS = 64;
export const MAX_SSE_LIFETIME_MS = 30 * 60_000;
const IDEA_ID = /^[a-z0-9-]{3,64}$/;
const RUN_ID = /^[A-Za-z0-9_.-]{1,128}$/;

export interface RelayRoutesDeps {
  relay: EventRelay;
  repo: SqliteRepo;
  /** Ownership check for the idea behind a run list. Default: repo.getIdea. */
  ideaExists?: (userId: string, ideaId: string) => Promise<boolean>;
  internalToken: string | undefined;
  /** Base URL of the Python agents server. */
  agentsUrl: string;
  heartbeatMs?: number;
  /** Max concurrent SSE streams (429 beyond). Default 64. */
  maxSubscribers?: number;
  /** Max lifetime of one SSE stream; the client reconnects with Last-Event-ID. Default 30 min. */
  maxStreamMs?: number;
  fetch?: typeof fetch;
  now?: () => Date;
  userId?: string;
}

/** RFC 9457 problem+json. */
export function problem(status: number, title: string, extra: Record<string, unknown> = {}): Response {
  return new Response(JSON.stringify({ type: "about:blank", title, status, ...extra }), {
    status,
    headers: { "content-type": "application/problem+json" },
  });
}

export function relayRoutes(deps: RelayRoutesDeps) {
  const app = new Hono();
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? (() => new Date());
  const heartbeatMs = deps.heartbeatMs ?? 15_000;
  const userId = deps.userId ?? LOCAL_USER_ID;
  const ideaExists = deps.ideaExists ?? (async (u: string, i: string) => (await deps.repo.getIdea(u, i)) !== null);
  const maxSubscribers = deps.maxSubscribers ?? MAX_SSE_SUBSCRIBERS;
  const maxStreamMs = deps.maxStreamMs ?? MAX_SSE_LIFETIME_MS;

  /* ---------- Python -> Node event batches ---------- */
  app.post(
    "/internal/events",
    async (c, next) => {
      if (!isInternal(c.req.raw, deps.internalToken)) return problem(401, "unauthorized");
      await next();
    },
    bodyLimit({ maxSize: MAX_EVENT_BODY_BYTES, onError: () => problem(413, "payload too large") }),
    async (c) => {
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        return problem(400, "body must be JSON");
      }
      if (!validateEventBatchShape(body)) return problem(400, "body must be {events: RunEvent[]} with 1..500 events");
      try {
        const stored = deps.relay.ingest(body.events);
        return c.json({ stored });
      } catch (e) {
        if (e instanceof EventValidationError) return problem(422, "invalid event", { index: e.index, detail: e.detail });
        if (e instanceof RunTerminalError) return problem(409, "run already finished", { runId: e.runId });
        if (e instanceof RunEventCapError) return problem(413, "too many events for this run", { runId: e.runId });
        throw e;
      }
    },
  );

  /* ---------- SSE ---------- */
  app.get("/v1/runs/:runId/events", (c) => {
    const runId = c.req.param("runId");
    if (!RUN_ID.test(runId)) return problem(400, "invalid run id");
    const raw = c.req.header("last-event-id") ?? c.req.query("after");
    const parsed = raw === undefined || raw === "" ? -1 : Number(raw);
    if (!Number.isInteger(parsed)) return problem(400, "after / Last-Event-ID must be an integer");
    // Unknown run: no runs row and nothing stored. (The proxy writes the row when a run starts.)
    if (!deps.repo.getRun(runId) && deps.repo.eventsSince(runId, -1, 1).length === 0) return problem(404, "run not found");
    if (deps.relay.subscriberCount >= maxSubscribers) return problem(429, "too many open event streams");
    c.header("x-accel-buffering", "no");
    const signal = c.req.raw.signal;
    return streamSSE(c, async (stream) => {
      // Subscribe only now that the stream is live, and tie it to every way the client can go away.
      const sub = deps.relay.subscribe(runId, parsed);
      const stop = () => sub.close();
      stream.onAbort(stop);
      signal.addEventListener("abort", stop);
      const lifetime = setTimeout(stop, maxStreamMs);
      lifetime.unref();
      if (signal.aborted) stop();
      try {
        while (!stream.aborted) {
          const e = await sub.next(heartbeatMs);
          if (e === null) break;
          if (e === undefined) await stream.write(": hb\n\n");
          else await stream.writeSSE({ id: String(e.seq), event: e.type, data: JSON.stringify(e) });
        }
      } finally {
        clearTimeout(lifetime);
        signal.removeEventListener("abort", stop);
        sub.close();
      }
    });
  });

  /* ---------- run lifecycle: proxy to Python ---------- */
  const agentsUp = async (path: string, init: RequestInit): Promise<Response | null> => {
    const headers = new Headers(init.headers);
    if (deps.internalToken) headers.set("authorization", `Bearer ${deps.internalToken}`);
    try {
      return await doFetch(`${deps.agentsUrl.replace(/\/$/, "")}${path}`, { ...init, headers, signal: AbortSignal.timeout(30_000) });
    } catch {
      return null;
    }
  };
  const unavailable = () => new Response(JSON.stringify({ error: "agents_unavailable" }), { status: 503, headers: { "content-type": "application/json" } });
  const passthrough = (r: Response) =>
    new Response(r.body, { status: r.status, headers: { "content-type": r.headers.get("content-type") ?? "application/json" } });

  app.post("/v1/runs", bodyLimit({ maxSize: 64 * 1024, onError: () => problem(413, "payload too large") }), async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return problem(400, "body must be JSON");
    }
    const v = checkRunCreate(body);
    if (!v.ok) return problem(422, "invalid run request", { detail: v.violations[0] ?? "invalid" });
    // Raw text, scenario and brief come from the stored idea, never from the caller.
    const idea = await deps.repo.getIdea(userId, v.value.ideaId);
    if (!idea) return problem(404, "idea not found");
    const missing = [
      ...(["problem", "customer", "payer"] as const).filter((k) => !idea.brief?.[k]),
      ...(["market", "funding"] as const).filter((k) => !idea.scenario?.[k]),
    ];
    // An edit whose model turn has not completed leaves the stored brief stale.
    const dirty = (await deps.repo.getIntake(userId, idea.id))?.dirty === true;
    if (idea.intakeStatus !== "ready" || dirty || missing.length) {
      return new Response(JSON.stringify({ error: "brief_incomplete", missing }), { status: 409, headers: { "content-type": "application/json" } });
    }
    const start: RunStartRequest = {
      ideaId: idea.id,
      raw: idea.raw,
      scenario: { market: idea.scenario!.market!, funding: idea.scenario!.funding! },
      brief: idea.brief!,
      ...(v.value.personas ? { personas: v.value.personas } : {}),
    };
    const r = await agentsUp("/v1/runs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(start) });
    if (!r) return unavailable();
    if (r.status === 200 || r.status === 201 || r.status === 202) {
      const text = await r.text();
      try {
        const { runId } = JSON.parse(text) as { runId?: unknown };
        if (typeof runId === "string") {
          const cur = deps.repo.getRun(runId);
          const t = now().toISOString();
          if (!cur) deps.repo.putRun({ id: runId, ideaId: idea.id, userId, state: "queued", status: {}, createdAt: t, updatedAt: t });
          // The relay may have seen the run's first events before this reply; fix the placeholder idea id.
          else if (cur.ideaId === "unknown") {
            deps.repo.putRun({ ...cur, ideaId: idea.id, updatedAt: t });
            deps.relay.adoptQuestions(runId, v.value.ideaId); // questions that arrived on run.done before the idea id was known
          }
        }
      } catch {
        /* non-JSON reply: pass it through untouched */
      }
      return new Response(text, { status: r.status, headers: { "content-type": r.headers.get("content-type") ?? "application/json" } });
    }
    return passthrough(r);
  });

  app.get("/v1/runs", async (c) => {
    const ideaId = c.req.query("ideaId");
    if (ideaId === undefined || !IDEA_ID.test(ideaId)) {
      return new Response(JSON.stringify({ error: "invalid request", messages: ["ideaId: required, ^[a-z0-9-]{3,64}$"] }), {
        status: 422,
        headers: { "content-type": "application/json" },
      });
    }
    if (!(await ideaExists(userId, ideaId))) return problem(404, "idea not found");
    return c.json(deps.repo.listRunsForIdea(userId, ideaId, 50).map(statusOf));
  });

  app.get("/v1/runs/:runId", async (c) => {
    const runId = c.req.param("runId");
    if (!RUN_ID.test(runId)) return problem(400, "invalid run id");
    const r = await agentsUp(`/v1/runs/${encodeURIComponent(runId)}`, { method: "GET" });
    if (!r) return unavailable();
    if (r.status === 404) {
      const rec = deps.repo.getRun(runId);
      return rec ? c.json(statusOf(rec)) : problem(404, "run not found");
    }
    return passthrough(r);
  });

  app.post("/v1/runs/:runId/cancel", async (c) => {
    const runId = c.req.param("runId");
    if (!RUN_ID.test(runId)) return problem(400, "invalid run id");
    // A chat turn id cancels through the chat endpoint of the agents server (it publishes run.error "cancelled").
    const isChat = deps.repo.getRun(runId)?.status.kind === "chat";
    const r = await agentsUp(isChat ? `/internal/chat/turns/${encodeURIComponent(runId)}/cancel` : `/v1/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST" });
    return r ? passthrough(r) : unavailable();
  });

  return app;
}

/** RunStatus-shaped view of a stored run, used when Python no longer knows it. */
function statusOf(r: ReturnType<SqliteRepo["getRun"]> & object) {
  // Chat and re-score bookkeeping is not part of RunStatus (additionalProperties: false).
  const { kind: _kind, sessionId: _sessionId, dimensionKey: _dimensionKey, questionId: _questionId, ...status } = r.status;
  return { runId: r.id, ideaId: r.ideaId, state: r.state, startedAt: r.createdAt, ...status };
}
