import { existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { createChat } from "@mye/chat";
import { Hono } from "hono";
import { httpAnswerEvaluator } from "./answers.js";
import { createApp, type ApiDeps } from "./app.js";
import { internalTokenFromEnv, LOCAL_USER_ID } from "./auth.js";
import { SqliteChatStore } from "./chat-store.js";
import { agentsUrlFromEnv, dbPathFromEnv, engineFromEnv, portFromEnv, repoFromEnv, webDistFromEnv } from "./config.js";
import { SqliteStageRepo } from "./stage-repo.js";
import { httpIdeaDigester } from "./idea-digest.js";
import { httpIdeaIntake } from "./idea-intake.js";
import { httpStageGenerator } from "./stages.js";
import { httpRescoreClient, RescoreService, type RescoreClient } from "./rescore.js";
import { personasProxy } from "./personas-proxy.js";
import { settingsProxy } from "./settings-proxy.js";
import { profileProxy } from "./profile-proxy.js";
import { localGuard, v1BodyLimit } from "./guard.js";
import { EventRelay, problem, relayPublisher, relayRoutes } from "./relay/index.js";
import { API_SEQ_BASE } from "@mye/events";
import type { SqliteRepo } from "./repo-sqlite.js";
import type { EngineClient } from "./engine.js";

export interface ServerDeps {
  repo: SqliteRepo;
  engine: EngineClient;
  internalToken: string | undefined;
  agentsUrl?: string;
  /** Directory of the built web app; missing directory means "not built yet". */
  webDist?: string;
  maxQueue?: number;
  heartbeatMs?: number;
  maxSubscribers?: number;
  maxStreamMs?: number;
  maxEventsPerRun?: number;
  /** The listening port, for the Host/Origin checks. A getter lets port 0 resolve after listen. Default: MYE_PORT / 4500. */
  port?: number | (() => number);
  /** Extra allowed browser origin (the Vite dev server). Default: MYE_DEV_ORIGIN. */
  devOrigin?: string;
  fetch?: typeof fetch;
  /** Python side of the re-score (tests stub it). Default: HTTP to the agents server. */
  rescoreClient?: RescoreClient;
  /** Extra api deps (tests: answers, now, newId). */
  api?: Partial<ApiDeps>;
}

/** Headers on every web app response (exported for tests). */
export const WEB_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data:; font-src 'self'; " +
    "connect-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
};

export function createServer(deps: ServerDeps) {
  const relay = new EventRelay(deps.repo, {
    ...(deps.maxQueue !== undefined ? { maxQueue: deps.maxQueue } : {}),
    ...(deps.maxEventsPerRun !== undefined ? { maxEventsPerRun: deps.maxEventsPerRun } : {}),
  });
  relay.purge();
  relay.startPurgeTimer();

  const port = deps.port ?? portFromEnv();
  const app = new Hono();
  app.use(
    "*",
    localGuard({
      port: typeof port === "function" ? port : () => port,
      internalToken: deps.internalToken,
      devOrigin: deps.devOrigin ?? process.env.MYE_DEV_ORIGIN,
    }),
  );
  app.use("/v1/*", v1BodyLimit(deps.internalToken));
  app.route(
    "/",
    relayRoutes({
      relay,
      repo: deps.repo,
      internalToken: deps.internalToken,
      agentsUrl: deps.agentsUrl ?? "http://127.0.0.1:4600",
      ...(deps.heartbeatMs !== undefined ? { heartbeatMs: deps.heartbeatMs } : {}),
      ...(deps.maxSubscribers !== undefined ? { maxSubscribers: deps.maxSubscribers } : {}),
      ...(deps.maxStreamMs !== undefined ? { maxStreamMs: deps.maxStreamMs } : {}),
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    }),
  );
  app.route(
    "/",
    settingsProxy({
      agentsUrl: deps.agentsUrl ?? "http://127.0.0.1:4600",
      internalToken: deps.internalToken,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    }),
  );
  app.route(
    "/",
    profileProxy({
      agentsUrl: deps.agentsUrl ?? "http://127.0.0.1:4600",
      internalToken: deps.internalToken,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    }),
  );
  app.route(
    "/",
    personasProxy({
      agentsUrl: deps.agentsUrl ?? "http://127.0.0.1:4600",
      internalToken: deps.internalToken,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    }),
  );
  const agentsUrl = deps.agentsUrl ?? "http://127.0.0.1:4600";
  const chat = createChat({
    store: new SqliteChatStore(deps.repo.db),
    internalToken: deps.internalToken,
    agentsUrl,
    userId: LOCAL_USER_ID,
    loadIdea: async (userId, ideaId) => {
      const idea = await deps.repo.getIdea(userId, ideaId);
      if (!idea) return null;
      const v = idea.currentVersion >= 1 ? await deps.repo.getVersion(ideaId, idea.currentVersion) : null;
      return { raw: idea.raw, stage: idea.stage, version: idea.currentVersion, overall: v?.summary.overall ?? null, report: v?.report ?? null };
    },
    // A chat turn streams like a run (its id is the run id) but is tagged kind "chat" so run lists skip it.
    registerRun: ({ turnId, sessionId, ideaId, userId }) => {
      const t = (deps.api?.now?.() ?? new Date()).toISOString();
      deps.repo.putRun({ id: turnId, ideaId: ideaId ?? "none", userId, state: "queued", status: { kind: "chat", sessionId }, createdAt: t, updatedAt: t });
    },
    unregisterRun: (turnId) => deps.repo.deleteRun(turnId),
    runState: (turnId) => deps.repo.getRun(turnId)?.state ?? null,
    // Synthetic terminal event in the API lane, so the turn's SSE ends and the relay marks the run.
    failRun: (turnId, code, message) => {
      try {
        relay.ingest([{ runId: turnId, seq: API_SEQ_BASE, ts: (deps.api?.now?.() ?? new Date()).toISOString(), type: "run.error", code, message }]);
      } catch (err) {
        console.warn(JSON.stringify({ level: "warn", msg: "chat failRun failed", err: (err as Error).message }));
      }
    },
    eventsSince: (runId, after, limit) => deps.repo.eventsSince(runId, after, limit),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.api?.now ? { now: deps.api.now } : {}),
  });
  relay.addListener(chat.onEvents);
  chat.reconcile(); // finish turns whose run ended while the server was down
  app.route("/", chat.app);
  const rescore = new RescoreService({
    qa: deps.repo.qa,
    runs: deps.repo,
    client: deps.rescoreClient ?? httpRescoreClient({ agentsUrl, internalToken: deps.internalToken, ...(deps.fetch ? { fetch: deps.fetch } : {}) }),
    ...(deps.api?.now ? { now: deps.api.now } : {}),
    // Synthetic terminal event in the API lane (like chat), when Python cannot be asked to end the run.
    failRun: (runId, code, message) => {
      try {
        relay.ingest([{ runId, seq: API_SEQ_BASE, ts: (deps.api?.now?.() ?? new Date()).toISOString(), type: "run.error", code, message }]);
      } catch (err) {
        console.warn(JSON.stringify({ level: "warn", msg: "rescore failRun failed", err: (err as Error).message }));
      }
    },
  });
  rescore.sweep(); // no run survives a restart: questions still `running` become failed / interrupted
  relay.addListener(rescore.onEvents);
  app.route(
    "/",
    createApp({
      rescore,
      repo: deps.repo,
      engine: deps.engine,
      events: relayPublisher(relay),
      qa: deps.repo.qa,
      stages: new SqliteStageRepo(deps.repo.db),
      generator: httpStageGenerator({ agentsUrl: deps.agentsUrl ?? "http://127.0.0.1:4600", internalToken: deps.internalToken, ...(deps.fetch ? { fetch: deps.fetch } : {}) }),
      digester: httpIdeaDigester({ agentsUrl: deps.agentsUrl ?? "http://127.0.0.1:4600", internalToken: deps.internalToken, ...(deps.fetch ? { fetch: deps.fetch } : {}) }),
      intake: httpIdeaIntake({ agentsUrl: deps.agentsUrl ?? "http://127.0.0.1:4600", internalToken: deps.internalToken, ...(deps.fetch ? { fetch: deps.fetch } : {}) }),
      answers: httpAnswerEvaluator({ agentsUrl: deps.agentsUrl ?? "http://127.0.0.1:4600", internalToken: deps.internalToken, ...(deps.fetch ? { fetch: deps.fetch } : {}) }),
      ...(deps.internalToken ? { internalToken: deps.internalToken } : {}),
      ...deps.api,
    } as ApiDeps),
  );

  /* ---------- static web app ---------- */
  const webDist = deps.webDist ? resolve(deps.webDist) : undefined;
  const indexPath = webDist ? resolve(webDist, "index.html") : undefined;
  if (webDist && indexPath && existsSync(indexPath)) {
    // Security headers for the web app (not /v1 or /internal). The CSP allows only our own scripts and
    // WebAssembly (the engine preview); everything rendered is text, so a CSP mostly contains future bugs.
    app.use("/*", async (c, next) => {
      await next();
      if (c.req.path.startsWith("/v1/") || c.req.path.startsWith("/internal/")) return;
      for (const [k, v] of Object.entries(WEB_SECURITY_HEADERS)) c.header(k, v);
    });
    // serveStatic wants a root relative to cwd.
    app.use("/*", serveStatic({ root: relative(process.cwd(), webDist) || "." }));
    app.get("*", (c) => (c.req.path.startsWith("/v1/") || c.req.path.startsWith("/internal/") ? problem(404, "not found") : c.html(readFileSync(indexPath, "utf8"))));
  } else {
    app.get("/", (c) => c.text("myencubetore API is running. The web app is not built yet (apps/web/dist is missing). Try GET /v1/chat/health.\n"));
  }
  app.notFound(() => problem(404, "not found"));
  app.onError((err) => {
    // Never log request bodies; the message only.
    console.error(JSON.stringify({ level: "error", msg: "unhandled", err: err.message }));
    return problem(500, "internal error");
  });

  return { app, relay, repo: deps.repo };
}

async function main() {
  process.env.MYE_ENV ??= "local";
  const internalToken = internalTokenFromEnv();
  if (!internalToken) {
    console.error("MYE_INTERNAL_TOKEN is missing or shorter than 32 characters. Start the platform with `pnpm dev`, which generates it.");
    process.exit(1);
  }
  process.umask(0o077); // data files (sqlite, wal, shm) are owner-only
  const dbPath = dbPathFromEnv();
  console.log(`db: ${dbPath}`);
  const repo = repoFromEnv();
  const port = portFromEnv();
  let listening = port;
  const { app, relay } = createServer({ repo, engine: engineFromEnv(), internalToken, agentsUrl: agentsUrlFromEnv(), webDist: webDistFromEnv(), port: () => listening });
  const server = serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, (info) => {
    listening = info.port;
    console.log(`node → http://127.0.0.1:${info.port}`);
  });
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    relay.close();
    server.close(() => {
      repo.close();
      process.exit(0);
    });
    setTimeout(() => {
      repo.close();
      process.exit(0);
    }, 3000).unref();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) void main();
