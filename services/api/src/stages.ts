import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { schemas, type Assessment, type BuildPlan, type LaunchBundle, type PrototypeSpec, type Report, type StageState } from "@mye/contracts";
import { incompleteMessage, passesGate } from "./engine.js";
import { buildBundleFiles, concatMarkdown, manifest } from "./export.js";
import type { QaRepo } from "./qa-repo.js";
import type { Repo } from "./repo.js";
import type { ArtifactKind, StageRepo } from "./stage-repo.js";
import { DEFAULT_GATE, STAGES, type Idea, type Stage, type StoredVersion } from "./types.js";
import { conditionTexts, dealbreakerTexts, evidenceNeeded, fmtPair } from "./verdict-text.js";
import type { ArtifactBasis } from "./stage-repo.js";
import { zip } from "./zip.js";

/* ---------- generator (Node side of POST /internal/stages/*) ---------- */

export interface StageGenerator {
  prototype(input: { ideaId: string; report: Report }): Promise<unknown>;
  plan(input: { ideaId: string; report: Report; prototype: PrototypeSpec }): Promise<unknown>;
}

/** The generator failed; `status` is what the api reports (429, 502, 503 or 504). */
export class GeneratorError extends Error {
  constructor(
    readonly status: 429 | 502 | 503 | 504,
    message: string,
  ) {
    super(message);
  }
}

export interface HttpGeneratorOptions {
  agentsUrl: string;
  internalToken: string | undefined;
  fetch?: typeof fetch;
  /** Python bounds the model call at 90 s; this is the outer limit. */
  timeoutMs?: number;
}

const UPSTREAM: Record<number, [429 | 503 | 504, string]> = {
  429: [429, "daily token budget reached"],
  503: [503, "no model provider available"],
  504: [504, "generation timed out"],
};

export function httpStageGenerator(opts: HttpGeneratorOptions): StageGenerator {
  const doFetch = opts.fetch ?? fetch;
  const base = opts.agentsUrl.replace(/\/$/, "");
  const post = async (path: string, body: unknown): Promise<unknown> => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (opts.internalToken) headers.authorization = `Bearer ${opts.internalToken}`;
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000) });
    } catch {
      throw new GeneratorError(502, "stage generator unreachable");
    }
    if (!res.ok) {
      console.warn(JSON.stringify({ level: "warn", msg: "stage generator error", status: res.status }));
      const mapped = UPSTREAM[res.status];
      throw mapped ? new GeneratorError(mapped[0], mapped[1]) : new GeneratorError(502, `stage generator returned ${res.status}`);
    }
    try {
      return await res.json();
    } catch {
      throw new GeneratorError(502, "stage generator returned invalid JSON");
    }
  };
  return {
    prototype: (input) => post("/internal/stages/prototype", input),
    plan: (input) => post("/internal/stages/plan", input),
  };
}

/* ---------- validators ---------- */

const BASE = "https://myencubetore.dev/schemas";
let compiled: { prototype: ValidateFunction; plan: ValidateFunction; change: ValidateFunction } | undefined;
function validators() {
  if (compiled) return compiled;
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats.default(ajv);
  for (const s of Object.values(schemas)) ajv.addSchema(s as object);
  const need = (ref: string) => {
    const v = ajv.getSchema(`${BASE}/stages.schema.json#/$defs/${ref}`);
    if (!v) throw new Error(`schema ${ref} not registered`);
    return v;
  };
  compiled = { prototype: need("PrototypeSpec"), plan: need("BuildPlan"), change: need("StageChangeRequest") };
  return compiled;
}

type Checked<T> = { ok: true; value: T } | { ok: false; violations: string[] };
function run<T>(v: ValidateFunction, x: unknown): Checked<T> {
  if (v(x)) return { ok: true, value: x as T };
  const violations = (v.errors ?? []).slice(0, 10).map((e) => `${e.instancePath || "/"} ${e.message ?? "invalid"}`.slice(0, 300));
  return { ok: false, violations: violations.length ? violations : ["invalid"] };
}
export const checkPrototype = (x: unknown) => run<PrototypeSpec>(validators().prototype, x);
export const checkPlan = (x: unknown) => run<BuildPlan>(validators().plan, x);

/** Duplicate ids inside one list make anchors ambiguous. */
function duplicateIds(label: string, ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const id of ids) (seen.has(id) ? dup : seen).add(id);
  return [...dup].map((id) => `duplicate ${label} id ${id}`);
}

/* ---------- routes ---------- */

export interface StageEnv {
  Variables: { userId: string; internal: boolean };
}

export interface StageCtx {
  repo: Repo;
  /** Assessment of a stored version (the stored one, or computed for versions that predate it). */
  assessmentOf: (v: StoredVersion) => Promise<Assessment>;
  stages?: StageRepo | undefined;
  generator?: StageGenerator | undefined;
  qa?: QaRepo | undefined;
  now: () => Date;
  ideaOr404: (userId: string, ideaId: string) => Promise<Idea>;
  readBody: (c: { req: { json: () => Promise<unknown> } }) => Promise<Record<string, unknown>>;
  fail: (status: 400 | 403 | 409 | 422 | 502, message: string, violations?: string[]) => never;
}

/** Why the gate is closed, by verdict. Only `go` opens it (empty list). Model 1 (legacy) keeps its original wording. */
export function gateReasons(a: Assessment, report: Pick<Report, "dimensions">): string[] {
  if (a.verdict === "go") return [];
  if (a.verdict === "incomplete") return [incompleteMessage(a)];
  const [o2, g2] = fmtPair(a.overall, a.gate);
  const below = `overall ${a.model === 1 ? a.overall : o2} is below the gate ${a.model === 1 ? a.gate : g2}`;
  if (a.model === 1) return [below];
  if (a.verdict === "needs-evidence") {
    const labels = evidenceNeeded(a, report).map((e) => e.label);
    return [`Evidence is too thin for a decision: ${labels.length ? labels.join(", ") : "overall confidence is low"}`];
  }
  const found = a.verdict === "no-go" ? [...dealbreakerTexts(a, report), ...conditionTexts(a, report)] : conditionTexts(a, report);
  // Never state "below the gate" unless it is true.
  return found.length ? found : [a.overall < a.gate ? below : "the conditions for Go are not met; see the report"];
}

export { DEFAULT_GATE };

/** JSON with sorted keys, for comparing documents regardless of key order. */
function canonical(x: unknown): string {
  if (Array.isArray(x)) return `[${x.map(canonical).join(",")}]`;
  if (x && typeof x === "object") return `{${Object.keys(x).sort().map((k) => `${JSON.stringify(k)}:${canonical((x as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(x);
}
const atLeast = (stage: Stage, min: Stage) => STAGES.indexOf(stage) >= STAGES.indexOf(min);

export function registerStageRoutes(app: Hono<StageEnv, any, any>, ctx: StageCtx): void {
  const { repo, fail } = ctx;
  const inFlight = new Set<string>();

  const latestVersion = async (idea: Idea): Promise<StoredVersion | null> => (idea.currentVersion ? await repo.getVersion(idea.id, idea.currentVersion) : null);
  const latestReport = async (idea: Idea): Promise<Report | null> => (await latestVersion(idea))?.report ?? null;
  const saved = (idea: Idea, kind: ArtifactKind) => ctx.stages?.latest(idea.id, kind) ?? null;

  /** Reasons the idea cannot move to `to` (empty = allowed), plus the score numbers when a report exists. */
  async function blockers(idea: Idea, to: Stage): Promise<{ reasons: string[]; overall?: number; threshold?: number; passes?: boolean; counts?: Pick<Assessment, "verdict" | "assessed" | "total"> }> {
    if (to === "prototype") {
      const stored = await latestVersion(idea);
      if (!stored) return { reasons: ["no report yet"] };
      const o = await ctx.assessmentOf(stored);
      const counts = { verdict: o.verdict, assessed: o.assessed, total: o.total };
      return { reasons: gateReasons(o, stored.report), overall: o.overall, threshold: o.gate, passes: passesGate(o), counts };
    }
    if (to === "plan") return { reasons: saved(idea, "prototype") ? [] : ["no saved prototype spec"] };
    if (to === "launch") return { reasons: saved(idea, "plan") ? [] : ["no saved build plan"] };
    return { reasons: [] };
  }

  /** `gate`: whether the next transition is open. overall/threshold always describe the latest report. */
  async function stageState(idea: Idea): Promise<StageState> {
    const next = STAGES[STAGES.indexOf(idea.stage) + 1];
    const b = next ? await blockers(idea, next) : { reasons: ["final stage"] };
    let { overall, threshold, counts } = b;
    if (overall === undefined) {
      const stored = await latestVersion(idea);
      if (stored) {
        const o = await ctx.assessmentOf(stored);
        overall = o.overall;
        counts = { verdict: o.verdict, assessed: o.assessed, total: o.total };
        threshold = o.gate;
      }
    }
    const artifacts = artifactInfo(idea);
    return {
      ideaId: idea.id,
      stage: idea.stage,
      gate: { ...(overall !== undefined ? { overall } : {}), ...(threshold !== undefined ? { threshold } : {}), ...(counts ?? {}), passed: b.reasons.length === 0, reasons: b.reasons },
      ...(artifacts ? { artifacts } : {}),
    } as StageState;
  }

  /** Latest artefacts and what they were built from; stale when a newer prototype or report exists. */
  function artifactInfo(idea: Idea): StageState["artifacts"] | undefined {
    const proto = saved(idea, "prototype");
    const plan = saved(idea, "plan");
    if (!proto && !plan) return undefined;
    const report = idea.currentVersion || undefined;
    const info = (a: NonNullable<typeof proto>, protoNow?: number) => ({
      version: a.version,
      ...(a.basis.prototypeVersion !== undefined ? { basedOnPrototype: a.basis.prototypeVersion } : {}),
      ...(a.basis.reportVersion !== undefined ? { basedOnReport: a.basis.reportVersion } : {}),
      stale:
        (report !== undefined && a.basis.reportVersion !== undefined && a.basis.reportVersion < report) ||
        (protoNow !== undefined && a.basis.prototypeVersion !== undefined && a.basis.prototypeVersion < protoNow),
    });
    return {
      ...(proto ? { prototype: info(proto) } : {}),
      ...(plan ? { plan: info(plan, proto?.version) } : {}),
    };
  }

  app.get("/ideas/:id/stage", async (c) => c.json(await stageState(await ctx.ideaOr404(c.get("userId"), c.req.param("id")))));

  app.post("/ideas/:id/stage", async (c) => {
    const idea = await ctx.ideaOr404(c.get("userId"), c.req.param("id"));
    const body = await ctx.readBody(c);
    const checked = run<{ to: Stage }>(validators().change, body);
    if (!checked.ok) fail(400, "to must be a stage", [`to must be one of ${STAGES.join(", ")}`]);
    const to = (checked as { ok: true; value: { to: Stage } }).value.to;
    const from = STAGES.indexOf(idea.stage);
    if (STAGES.indexOf(to) !== from + 1) throw new HTTPException(409, { message: `can only move ${idea.stage} → ${STAGES[from + 1] ?? "(done)"}` });
    const b = await blockers(idea, to);
    if (b.reasons.length) {
      // gate refusals keep the fields the web app reads (overall, gate as a number, reason)
      const gateFields = to === "prototype" && b.overall !== undefined ? { ok: false, overall: b.overall, gate: b.threshold, reason: b.counts?.verdict === "incomplete" ? "incomplete" : b.counts?.verdict === "needs-evidence" ? "needs evidence" : "below gate", ...(b.counts ?? {}) } : {};
      return c.json({ error: b.reasons[0], violations: b.reasons, ...gateFields }, 409);
    }
    if (!(await repo.setStage(idea.userId, idea.id, to, idea.stage))) throw new HTTPException(409, { message: "the stage changed concurrently; reload and retry" });
    return c.json(await stageState({ ...idea, stage: to }));
  });

  /* ----- artefacts ----- */
  const needStages = (): StageRepo => {
    if (!ctx.stages) throw new HTTPException(501, { message: "stage artefacts are not configured" });
    return ctx.stages;
  };
  const needGenerator = (): StageGenerator => {
    if (!ctx.generator) throw new HTTPException(501, { message: "stage generation is not wired yet (services/agents)" });
    return ctx.generator;
  };
  const requireStage = (idea: Idea, min: Stage) => {
    if (!atLeast(idea.stage, min)) fail(409, `stage must be ${min} or later (currently ${idea.stage})`, [`move the idea to ${min} first`]);
  };
  const needPrototype = (idea: Idea): { spec: PrototypeSpec; version: number } => {
    const p = saved(idea, "prototype");
    if (!p) fail(409, "no saved prototype spec", ["generate or save a prototype first"]);
    return { spec: p!.json as unknown as PrototypeSpec, version: p!.version };
  };

  const guarded = async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    if (inFlight.has(key)) throw new HTTPException(409, { message: "a generation for this idea is already running" });
    inFlight.add(key);
    try {
      return await fn();
    } finally {
      inFlight.delete(key);
    }
  };
  const generated = async (fn: () => Promise<unknown>): Promise<unknown> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof GeneratorError) throw e.status === 502 ? new HTTPException(502, { message: e.message }) : new HTTPException(e.status, { message: e.message });
      throw e;
    }
  };

  const store = (idea: Idea, kind: ArtifactKind, doc: Record<string, unknown>, basis: ArtifactBasis) => {
    const row = needStages().append(idea.id, kind, ctx.now().toISOString(), (version) => ({ ...doc, ideaId: idea.id, version }), basis);
    if (!row) fail(409, "too many versions stored for this idea");
    return row!.json;
  };

  /* prototype */
  app.get("/ideas/:id/prototype", async (c) => {
    const idea = await ctx.ideaOr404(c.get("userId"), c.req.param("id"));
    const p = needStages().latest(idea.id, "prototype");
    if (!p) throw new HTTPException(404, { message: "no prototype yet" });
    return c.json(p.json);
  });

  app.post("/ideas/:id/prototype", async (c) => {
    const idea = await ctx.ideaOr404(c.get("userId"), c.req.param("id"));
    needStages();
    const gen = needGenerator();
    requireStage(idea, "prototype");
    const report = await latestReport(idea);
    if (!report) fail(409, "no report yet");
    return guarded(`${idea.id}/prototype`, async () => {
      const out = (await generated(() => gen.prototype({ ideaId: idea.id, report: report! }))) as Record<string, unknown>;
      const checked = checkPrototype({ ...out, ideaId: idea.id, version: 1 });
      if (!checked.ok) fail(502, "generator returned an invalid prototype", checked.violations);
      return c.json(store(idea, "prototype", out, { reportVersion: report!.version }), 201);
    });
  });

  app.put("/ideas/:id/prototype", async (c) => {
    const idea = await ctx.ideaOr404(c.get("userId"), c.req.param("id"));
    needStages();
    requireStage(idea, "prototype");
    const body = await ctx.readBody(c);
    const checked = checkPrototype(body);
    if (!checked.ok) fail(400, "invalid prototype", checked.violations);
    const spec = (checked as { ok: true; value: PrototypeSpec }).value;
    if (spec.ideaId !== idea.id) fail(422, "ideaId does not match the idea", ["ideaId does not match the idea"]);
    const dups = [...duplicateIds("feature", spec.features.map((f) => f.id)), ...duplicateIds("screen", spec.screens.map((s) => s.id))];
    if (dups.length) fail(422, "duplicate ids", dups);
    const basis = saved(idea, "prototype")?.basis ?? (idea.currentVersion ? { reportVersion: idea.currentVersion } : {});
    return c.json(store(idea, "prototype", spec as unknown as Record<string, unknown>, basis), 200);
  });

  /* plan */
  app.get("/ideas/:id/plan", async (c) => {
    const idea = await ctx.ideaOr404(c.get("userId"), c.req.param("id"));
    const p = needStages().latest(idea.id, "plan");
    if (!p) throw new HTTPException(404, { message: "no build plan yet" });
    return c.json(p.json);
  });

  app.post("/ideas/:id/plan", async (c) => {
    const idea = await ctx.ideaOr404(c.get("userId"), c.req.param("id"));
    needStages();
    const gen = needGenerator();
    requireStage(idea, "plan");
    const proto = needPrototype(idea);
    const report = await latestReport(idea);
    if (!report) fail(409, "no report yet");
    return guarded(`${idea.id}/plan`, async () => {
      const out = (await generated(() => gen.plan({ ideaId: idea.id, report: report!, prototype: proto.spec }))) as Record<string, unknown>;
      const checked = checkPlan({ ...out, ideaId: idea.id, version: 1 });
      if (!checked.ok) fail(502, "generator returned an invalid build plan", checked.violations);
      return c.json(store(idea, "plan", out, { prototypeVersion: proto.version, reportVersion: report!.version }), 201);
    });
  });

  app.put("/ideas/:id/plan", async (c) => {
    const idea = await ctx.ideaOr404(c.get("userId"), c.req.param("id"));
    needStages();
    requireStage(idea, "plan");
    const proto = needPrototype(idea);
    const body = await ctx.readBody(c);
    const checked = checkPlan(body);
    if (!checked.ok) fail(400, "invalid build plan", checked.violations);
    const plan = (checked as { ok: true; value: BuildPlan }).value;
    if (plan.ideaId !== idea.id) fail(422, "ideaId does not match the idea", ["ideaId does not match the idea"]);
    const dups = duplicateIds("phase", plan.phases.map((p) => p.id));
    if (dups.length) fail(422, "duplicate ids", dups);
    // `finance` is engine output for the generated plan: edits cannot change it, and it is dropped as soon as
    // the phases or the staffing differ from the stored plan (it would describe a plan that no longer exists).
    const { finance: _ignored, ...rest } = plan as BuildPlan & { finance?: unknown };
    const prev = saved(idea, "plan");
    const same = prev !== null && canonical(prev.json.phases) === canonical(plan.phases) && canonical(prev.json.staffing) === canonical(plan.staffing);
    const keep = same ? prev.json.finance : undefined;
    // the basis stays that of the generated plan: an edit does not make it newer than what it was built on
    const basis = prev?.basis ?? { prototypeVersion: proto.version, ...(idea.currentVersion ? { reportVersion: idea.currentVersion } : {}) };
    return c.json(store(idea, "plan", { ...rest, ...(keep !== undefined ? { finance: keep } : {}) }, basis), 200);
  });

  /* launch bundle */
  const format = (raw: string | undefined): LaunchBundle["format"] => {
    if (raw === undefined || raw === "zip") return "zip";
    if (raw === "markdown") return "markdown";
    return fail(422, "format must be zip or markdown", ["format must be zip or markdown"]);
  };

  async function bundle(idea: Idea) {
    requireStage(idea, "plan");
    const stored = await latestVersion(idea);
    const report = stored?.report ?? null;
    const proto = saved(idea, "prototype");
    const plan = saved(idea, "plan");
    const missing = [!report && "no report yet", !proto && "no saved prototype spec", !plan && "no saved build plan"].filter((x): x is string => !!x);
    if (missing.length) fail(409, "launch bundle is not ready", missing);
    const assessment = await ctx.assessmentOf(stored!);
    const files = buildBundleFiles({
      ideaId: idea.id,
      raw: idea.raw,
      report: report!,
      assessment,
      prototype: proto!.json as unknown as PrototypeSpec,
      plan: plan!.json as unknown as BuildPlan,
      prototypeBasis: proto!.basis,
      planBasis: plan!.basis,
      latestPrototypeVersion: proto!.version,
      latestReportVersion: report!.version,
      questions: ctx.qa?.listQuestions(idea.id) ?? [],
    });
    return files;
  }

  app.get("/ideas/:id/launch", async (c) => {
    const idea = await ctx.ideaOr404(c.get("userId"), c.req.param("id"));
    const fmt = format(c.req.query("format"));
    const files = await bundle(idea);
    const listed = fmt === "zip" ? files.map((f) => ({ path: f.path, bytes: Buffer.byteLength(f.content) })) : [{ path: `${idea.id}.md`, bytes: Buffer.byteLength(concatMarkdown(files)) }];
    return c.json(manifest(idea.id, ctx.now().toISOString(), fmt, listed));
  });

  app.get("/ideas/:id/launch/export", async (c) => {
    const idea = await ctx.ideaOr404(c.get("userId"), c.req.param("id"));
    const fmt = format(c.req.query("format"));
    const files = await bundle(idea);
    const headers = { "x-content-type-options": "nosniff", "cache-control": "no-store" };
    if (fmt === "markdown") {
      return new Response(concatMarkdown(files), { headers: { ...headers, "content-type": "text/markdown; charset=utf-8", "content-disposition": `attachment; filename="${idea.id}-launch.md"` } });
    }
    const data = zip(files.map((f) => ({ path: f.path, data: f.content })));
    return new Response(new Uint8Array(data), { headers: { ...headers, "content-type": "application/zip", "content-disposition": `attachment; filename="${idea.id}-launch.zip"` } });
  });
}
