import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Report, ReportPatch } from "@mye/contracts";
import { Sequencer, type Publisher } from "@mye/events";
import type { AnswerEvaluator } from "./answers.js";
import { EngineError, type EngineClient } from "./engine.js";
import { groundingViolations } from "./grounding.js";
import { ConflictError, type Repo } from "./repo.js";
import { STAGES, type Idea, type Stage } from "./types.js";

export interface ApiDeps {
  repo: Repo;
  engine: EngineClient;
  events?: Publisher;
  answers?: AnswerEvaluator;
  now?: () => Date;
  newId?: () => string;
  /** Resolves the caller. Lambda: JWT `sub` from the HTTP API authorizer. Local: `x-mye-user` header. */
  userOf?: (req: Request, env: unknown) => string | null;
}

type Env = { Variables: { userId: string } };

const IDEA_ID = /^[a-z0-9-]{3,64}$/;

export function createApp(deps: ApiDeps) {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => `idea-${crypto.randomUUID().slice(0, 8)}`);
  const userOf = deps.userOf ?? defaultUserOf;
  const app = new Hono<Env>().basePath("/v1");

  app.use("*", async (c, next) => {
    const u = userOf(c.req.raw, c.env);
    if (!u) throw new HTTPException(401, { message: "unauthenticated" });
    c.set("userId", u);
    await next();
  });

  const ideaOr404 = async (userId: string, ideaId: string) => {
    const idea = await deps.repo.getIdea(userId, ideaId);
    if (!idea) throw new HTTPException(404, { message: `idea ${ideaId} not found` });
    return idea;
  };

  /* ---------- ideas ---------- */
  app.post("/ideas", async (c) => {
    const body = await c.req.json<{ raw?: string; id?: string }>();
    const raw = body.raw?.trim() ?? "";
    if (raw.length < 10) throw new HTTPException(400, { message: "raw idea must be at least 10 characters" });
    const id = body.id ?? newId();
    if (!IDEA_ID.test(id)) throw new HTTPException(400, { message: "id must match ^[a-z0-9-]{3,64}$" });
    const idea: Idea = { id, userId: c.get("userId"), raw, stage: "dd", currentVersion: 0, createdAt: now().toISOString() };
    await deps.repo.createIdea(idea);
    return c.json(idea, 201);
  });
  app.get("/ideas", async (c) => c.json(await deps.repo.listIdeas(c.get("userId"))));
  app.get("/ideas/:id", async (c) => c.json(await ideaOr404(c.get("userId"), c.req.param("id"))));

  /* ---------- reports ---------- */
  app.get("/reports/:ideaId/versions", async (c) => {
    await ideaOr404(c.get("userId"), c.req.param("ideaId"));
    return c.json(await deps.repo.listVersions(c.req.param("ideaId")));
  });

  app.get("/reports/:ideaId/versions/:v", async (c) => {
    const idea = await ideaOr404(c.get("userId"), c.req.param("ideaId"));
    const raw = c.req.param("v");
    const v = raw === "latest" ? idea.currentVersion : Number(raw);
    const stored = Number.isInteger(v) && v > 0 ? await deps.repo.getVersion(idea.id, v) : null;
    if (!stored) throw new HTTPException(404, { message: `version ${raw} not found` });
    return c.json(stored);
  });

  /** Version 1 is written once by the pipeline (system author). Later versions only via patches. */
  app.post("/reports/:ideaId/versions", async (c) => {
    const idea = await ideaOr404(c.get("userId"), c.req.param("ideaId"));
    if (idea.currentVersion !== 0) throw new HTTPException(409, { message: "report already initialised; send a patch" });
    const report = await c.req.json<Report>();
    if (report.ideaId !== idea.id || report.version !== 1) throw new HTTPException(400, { message: "expected version 1 of this idea" });
    const { overall } = await engineOr502(() => deps.engine.overall(report));
    await appendOr409(idea, { report, summary: { version: 1, author: "system:pipeline", reason: "Initial report", overall, createdAt: now().toISOString() } });
    return c.json({ version: 1, overall }, 201);
  });

  app.post("/reports/:ideaId/patches", async (c) => {
    const idea = await ideaOr404(c.get("userId"), c.req.param("ideaId"));
    const patch = await c.req.json<ReportPatch>();
    const shape = patchShapeViolations(patch);
    if (shape.length) throw new HTTPException(400, { message: `invalid patch: ${shape.join("; ")}` });
    const result = await applyPatch(idea, patch);
    return c.json(result, 201);
  });

  /* ---------- Q&A answers ---------- */
  app.post("/ideas/:id/answers", async (c) => {
    const idea = await ideaOr404(c.get("userId"), c.req.param("id"));
    if (!deps.answers) throw new HTTPException(501, { message: "answer evaluation is not wired yet (services/agents)" });
    const body = await c.req.json<{ questionId: string; text: string }>();
    const verdict = await deps.answers.evaluate({ ideaId: idea.id, questionId: body.questionId, text: body.text, baseVersion: idea.currentVersion });
    const applied = verdict.patch ? await applyPatch(idea, verdict.patch) : null;
    return c.json({ ...verdict, applied });
  });

  /* ---------- stage gates ---------- */
  app.post("/ideas/:id/stage", async (c) => {
    const idea = await ideaOr404(c.get("userId"), c.req.param("id"));
    const { to } = await c.req.json<{ to: Stage }>();
    const from = STAGES.indexOf(idea.stage);
    if (STAGES.indexOf(to) !== from + 1) throw new HTTPException(409, { message: `can only move ${idea.stage} → ${STAGES[from + 1] ?? "(done)"}` });
    if (to === "prototype") {
      const latest = idea.currentVersion ? await deps.repo.getVersion(idea.id, idea.currentVersion) : null;
      if (!latest) throw new HTTPException(409, { message: "no report yet" });
      const { overall, passesGate } = await engineOr502(() => deps.engine.overall(latest.report));
      if (!passesGate) return c.json({ ok: false, overall, gate: latest.report.gate ?? 6.5, reason: "below gate" }, 409);
    }
    await deps.repo.setStage(idea.userId, idea.id, to);
    return c.json({ ok: true, stage: to });
  });

  app.onError((err, c) => {
    if (err instanceof HTTPException) return jsonError(err.status, err.message);
    console.error(JSON.stringify({ level: "error", msg: err.message, name: err.name }));
    return jsonError(500, "internal");
  });

  async function applyPatch(idea: Idea, patch: ReportPatch) {
    if (patch.ideaId !== idea.id) throw new HTTPException(400, { message: "patch.ideaId mismatch" });
    if (patch.baseVersion !== idea.currentVersion) {
      throw new HTTPException(409, { message: `stale baseVersion ${patch.baseVersion}; current is ${idea.currentVersion}` });
    }
    const base = await deps.repo.getVersion(idea.id, idea.currentVersion);
    if (!base) throw new HTTPException(409, { message: "no report yet" });
    const problems = groundingViolations(base.report, patch);
    if (problems.length) throw new HTTPException(422, { message: `ungrounded patch: ${problems.join("; ")}` });
    const res = await engineOr502(() => deps.engine.applyPatch(base.report, patch));
    const version = idea.currentVersion + 1;
    const report = { ...res.report, version, createdAt: now().toISOString() };
    await appendOr409(idea, {
      report,
      patch,
      summary: { version, author: `${patch.author.kind}:${patch.author.id}`, reason: patch.reason, overall: res.overallAfter, createdAt: report.createdAt },
    });
    if (deps.events && patch.author.runId) {
      // seq offset 1e6 keeps API events after the producing run's own events
      const seq = new Sequencer(patch.author.runId, 1_000_000 + version);
      await deps.events
        .publish(patch.author.runId, [seq.next({ type: "report.version.created", ideaId: idea.id, version, overallBefore: res.overallBefore, overallAfter: res.overallAfter, changed: res.changed })])
        .catch((e: Error) => console.warn(JSON.stringify({ level: "warn", msg: "event publish failed", err: e.message })));
    }
    return { version, overallBefore: res.overallBefore, overallAfter: res.overallAfter, changed: res.changed };
  }

  async function appendOr409(idea: Idea, v: Parameters<Repo["appendVersion"]>[2]) {
    try {
      await deps.repo.appendVersion(idea.userId, idea.id, v);
    } catch (e) {
      if (e instanceof ConflictError) throw new HTTPException(409, { message: e.message });
      throw e;
    }
  }

  return app;
}

/** Edge checks for the text-carrying ops (mirrors patch.schema.json). Create-needs-text is enforced by the engine. */
function patchShapeViolations(patch: ReportPatch): string[] {
  const out: string[] = [];
  for (const op of patch.ops ?? []) {
    if (op.op === "setThesis" && (typeof op.thesis !== "string" || op.thesis.length < 10)) out.push("setThesis: thesis must be at least 10 characters");
    if (op.op === "setAssumption" && op.text !== undefined && (typeof op.text !== "string" || op.text.length < 3)) {
      out.push(`setAssumption ${op.assumptionId}: text must be at least 3 characters`);
    }
  }
  return out;
}

async function engineOr502<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof EngineError) {
      const status = e.code === "validation" ? 422 : 502;
      throw new HTTPException(status, { message: `engine: ${e.message}` });
    }
    throw e;
  }
}

function jsonError(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), { status, headers: { "content-type": "application/json" } });
}

function defaultUserOf(req: Request, env: unknown): string | null {
  const claims = (env as { event?: { requestContext?: { authorizer?: { jwt?: { claims?: { sub?: string } } } } } } | undefined)?.event
    ?.requestContext?.authorizer?.jwt?.claims;
  if (claims?.sub) return claims.sub;
  if (process.env.MYE_ENV === "local" || process.env.NODE_ENV === "test") return req.headers.get("x-mye-user");
  return null;
}
