import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Assessment, AnswerRecord, AnswerResponse, AnswerVerdict, Question, QuestionList, Report, ReportDiff, ReportPatch, Rescore, RescoreRefusalCode, VersionSummary } from "@mye/contracts";
import { API_SEQ_BASE, Sequencer, type Publisher } from "@mye/events";
import { EvaluatorError, type AnswerEvaluator } from "./answers.js";
import { diffReports } from "./diff.js";
import { EngineError, type EngineClient } from "./engine.js";
import { groundingViolations } from "./grounding.js";
import { isInternal, LOCAL_USER_ID } from "./auth.js";
import { founderViolations, ownershipViolations, systemViolations } from "./ownership.js";
import { buildReportPdf, ideaTitle, slugify } from "./pdf/report-pdf.js";
import { MAX_ANSWER_ATTEMPTS, type QaRepo } from "./qa-repo.js";
import { hasAnswerFinding, MAX_RESCORE_ATTEMPTS, isRescoreRun, rescorePlan, type RescoreService } from "./rescore.js";
import { resolveDimensionKey, sanitizeEvaluatorPatch } from "./qa-rules.js";
import { ConflictError, type Repo } from "./repo.js";
import { IdeaDigestError, type IdeaDigester } from "./idea-digest.js";
import type { IdeaIntake } from "./idea-intake.js";
import { reconcileIntake, registerIntakeRoutes } from "./intake-routes.js";
import { registerStageRoutes, type StageGenerator } from "./stages.js";
import type { StageRepo } from "./stage-repo.js";
import type { Idea, IntakeRecord, StoredVersion } from "./types.js";
import { checkAnswerRequest, checkIdeaCreate, checkIdeaUpdate, checkPatch, checkReport } from "./validate.js";

export interface ApiDeps {
  repo: Repo;
  engine: EngineClient;
  events?: Publisher;
  answers?: AnswerEvaluator;
  /** Founder Q&A store. Unset: the question and answer routes answer 501. */
  qa?: QaRepo;
  /** Re-score after an answer (services/agents). Unset: answers carry no `rescore` and the retry route answers 501. */
  rescore?: RescoreService;
  /** Stage artefact store. Unset: prototype and plan routes answer 501. */
  stages?: StageRepo;
  /** Generates prototype specs and build plans (services/agents). Unset: generation answers 501. */
  generator?: StageGenerator;
  /** Produces an idea title and summary from the raw text. Unset: ideas are stored without them. */
  digester?: IdeaDigester;
  /** One turn of the guided idea intake (services/agents). Unset: the intake routes answer 501. */
  intake?: IdeaIntake;
  now?: () => Date;
  newId?: () => string;
  /** Bearer token of the trusted local processes (Python agents). Unset: nobody is internal. */
  internalToken?: string;
  /** Resolves the caller; null = 401. Default: single local user; internal callers may name one via `x-mye-user`. */
  userOf?: (req: Request, env: unknown) => string | null;
}

type Env = { Variables: { userId: string; internal: boolean } };

/** A rejected request with a machine-readable list of reasons. Body: {error, violations?}. */
class Rejection extends HTTPException {
  constructor(
    status: 400 | 403 | 409 | 422 | 502,
    message: string,
    readonly violations?: string[],
    /** Machine-readable code (the engine's rejection code, passed through unchanged). */
    readonly code?: string,
  ) {
    super(status, { message });
  }
}

/** Assessments computed on read for old versions kept in memory. */
const ASSESSMENT_CACHE_MAX = 500;
const IDEA_ID = /^[a-z0-9-]{3,64}$/;
/** runs.schema RunStartRequest.raw maxLength */
const IDEA_RAW_MAX = 4000;
const IDEA_RAW_MIN = 10;

export function createApp(deps: ApiDeps) {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? (() => `idea-${crypto.randomUUID().slice(0, 8)}`);
  const userOf =
    deps.userOf ??
    ((req: Request) => (isInternal(req, deps.internalToken) ? (req.headers.get("x-mye-user") || LOCAL_USER_ID) : LOCAL_USER_ID));
  const app = new Hono<Env>().basePath("/v1");

  app.use("*", async (c, next) => {
    const u = userOf(c.req.raw, c.env);
    if (!u) throw new HTTPException(401, { message: "unauthenticated" });
    c.set("userId", u);
    c.set("internal", isInternal(c.req.raw, deps.internalToken));
    await next();
  });

  const ideaOr404 = async (userId: string, ideaId: string) => {
    const idea = await deps.repo.getIdea(userId, ideaId);
    if (!idea) throw new HTTPException(404, { message: `idea ${ideaId} not found` });
    return idea;
  };

  /** Parses the JSON body; anything unparsable is a 400, never a 500. */
  const readJson = async (c: { req: { json: () => Promise<unknown> } }): Promise<unknown> => {
    try {
      return await c.req.json();
    } catch {
      throw new Rejection(400, "body must be valid JSON", ["body is not valid JSON"]);
    }
  };
  const objectBody = async (c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown>> => {
    const b = await readJson(c);
    if (typeof b !== "object" || b === null || Array.isArray(b)) throw new Rejection(400, "body must be a JSON object", ["body must be a JSON object"]);
    return b as Record<string, unknown>;
  };

  /* ---------- ideas ---------- */
  app.post("/ideas", async (c) => {
    const body = await objectBody(c);
    const checked = checkIdeaCreate(body);
    if (!checked.ok) throw new Rejection(400, `invalid idea: ${checked.violations.join("; ")}`, checked.violations);
    const copyOf = typeof body.copyOf === "string" ? body.copyOf : undefined;
    const violations: string[] = [];
    if (copyOf !== undefined && body.raw !== undefined) violations.push("send raw or copyOf, not both");
    const raw = typeof body.raw === "string" ? body.raw.trim() : "";
    if (copyOf === undefined && (raw.length < IDEA_RAW_MIN || raw.length > IDEA_RAW_MAX)) {
      violations.push(`raw must be ${IDEA_RAW_MIN}..${IDEA_RAW_MAX} characters after trimming`);
    }
    if (violations.length) throw new Rejection(400, `invalid idea: ${violations.join("; ")}`, violations);
    const id = typeof body.id === "string" ? body.id : newId();
    if (!IDEA_ID.test(id)) throw new Rejection(400, "id must match ^[a-z0-9-]{3,64}$", ["id must match ^[a-z0-9-]{3,64}$"]);
    const idea: Idea = { id, userId: c.get("userId"), raw, stage: "dd", currentVersion: 0, createdAt: now().toISOString() };
    let transcript: IntakeRecord | undefined;
    if (copyOf !== undefined) {
      // A copy keeps the text, digest, brief, scenario and intake of the source; it starts at stage dd without a report, and skips the digest call.
      const src = await ideaOr404(idea.userId, copyOf);
      idea.raw = src.raw;
      for (const k of ["title", "summary", "intakeStatus", "brief", "scenario"] as const) if (src[k] !== undefined) Object.assign(idea, { [k]: structuredClone(src[k]) });
      transcript = (await deps.repo.getIntake(src.userId, src.id)) ?? undefined;
    } else if (deps.digester) {
      // The digest is best effort: any failure still creates the idea. Only the status or error type is logged, never the text.
      try {
        const d = await deps.digester.digest(raw);
        idea.title = d.title;
        idea.summary = d.summary;
      } catch (e) {
        console.warn(JSON.stringify({ level: "warn", msg: "idea digest failed on create", ...(e instanceof IdeaDigestError ? { status: e.status } : { type: e instanceof Error ? e.name : "unknown" }) }));
      }
    }
    try {
      await deps.repo.createIdea(idea, transcript);
    } catch (e) {
      if (e instanceof ConflictError) throw new Rejection(409, "idea exists");
      throw e;
    }
    return c.json(idea, 201);
  });
  const intakeRunning = new Set<string>(); // ideas with an intake model turn in flight
  app.patch("/ideas/:id", async (c) => {
    const body = await objectBody(c);
    const checked = checkIdeaUpdate(body);
    if (!checked.ok) throw new Rejection(422, `invalid idea update: ${checked.violations.join("; ")}`, checked.violations);
    if (checked.value.scenario && intakeRunning.has(c.req.param("id"))) throw new Rejection(409, "an intake turn is running for this idea; try again when it finishes");
    const updated = await deps.repo.updateIdea(c.get("userId"), c.req.param("id"), checked.value);
    if (!updated) throw new HTTPException(404, { message: `idea ${c.req.param("id")} not found` });
    if (checked.value.scenario) await reconcileIntake(deps.repo, updated, checked.value.scenario);
    return c.json(updated);
  });
  registerIntakeRoutes(app, {
    repo: deps.repo,
    intake: deps.intake,
    running: intakeRunning,
    ideaOr404,
    readOptionalBody: async (c) => {
      const t = await c.req.text();
      if (t.trim() === "") return null;
      try {
        return JSON.parse(t) as unknown;
      } catch {
        throw new Rejection(400, "body must be valid JSON", ["body is not valid JSON"]);
      }
    },
    fail: (status, message, violations) => {
      throw new Rejection(status, message, violations);
    },
    error: (status, message) => jsonError(status, message),
  });
  /** Regenerates the title and summary from the stored raw text. */
  app.post("/ideas/:id/digest", async (c) => {
    const idea = await ideaOr404(c.get("userId"), c.req.param("id"));
    if (!deps.digester) throw new HTTPException(501, { message: "idea digest is not configured" });
    let d;
    try {
      d = await deps.digester.digest(idea.raw);
    } catch (e) {
      const status = e instanceof IdeaDigestError ? e.status : 502;
      console.warn(JSON.stringify({ level: "warn", msg: "idea digest failed", status }));
      return jsonError(status, "idea digest failed");
    }
    const updated = await deps.repo.updateIdea(idea.userId, idea.id, { title: d.title, summary: d.summary });
    if (!updated) throw new HTTPException(404, { message: `idea ${idea.id} not found` });
    return c.json(updated);
  });
  app.get("/ideas", async (c) => c.json(await deps.repo.listIdeas(c.get("userId"))));
  app.get("/ideas/:id", async (c) => c.json(await ideaOr404(c.get("userId"), c.req.param("id"))));

  /* ---------- reports ---------- */
  /** The assessment of a stored version: the stored one, or computed now for versions stored before the scoring model 2. */
  // Version rows are immutable: an assessment computed on read for a version stored before this change is kept (bounded, LRU, memory only).
  const computed = new Map<string, Assessment>();
  const assessmentOf = async (v: StoredVersion): Promise<Assessment> => {
    if (v.summary.assessment) return v.summary.assessment;
    const key = `${v.report.ideaId}/${v.summary.version}`;
    const hit = computed.get(key);
    if (hit) {
      computed.delete(key);
      computed.set(key, hit); // most recently used last
      return hit;
    }
    const a = await engineOr502(() => deps.engine.assess(v.report), true);
    computed.set(key, a);
    if (computed.size > ASSESSMENT_CACHE_MAX) computed.delete(computed.keys().next().value as string);
    return a;
  };
  /** Summary with verdict and confidence (and the full assessment when `full`); computed on read, not backfilled, for older versions. */
  const summaryOf = async (v: StoredVersion, full: boolean): Promise<VersionSummary> => {
    const { assessment: stored, ...rest } = v.summary;
    if (rest.verdict !== undefined && rest.confidence !== undefined && (!full || stored)) return full && stored ? { ...rest, assessment: stored } : rest;
    const a = stored ?? (await assessmentOf(v));
    return { ...rest, verdict: a.verdict, confidence: a.confidence, ...(full ? { assessment: a } : {}) };
  };

  /** List route: verdict and confidence per version, never the full assessment (keeps the payload small). */
  app.get("/reports/:ideaId/versions", async (c) => {
    const ideaId = c.req.param("ideaId");
    await ideaOr404(c.get("userId"), ideaId);
    const out: VersionSummary[] = [];
    for (const s of await deps.repo.listVersions(ideaId)) {
      const { assessment: _omit, ...lean } = s;
      if (lean.verdict !== undefined && lean.confidence !== undefined) {
        out.push(lean);
        continue;
      }
      const stored = await deps.repo.getVersion(ideaId, s.version);
      out.push(stored ? await summaryOf(stored, false) : lean);
    }
    return c.json(out);
  });

  app.get("/reports/:ideaId/versions/:v", async (c) => {
    const idea = await ideaOr404(c.get("userId"), c.req.param("ideaId"));
    const raw = c.req.param("v");
    const v = raw === "latest" ? idea.currentVersion : Number(raw);
    const stored = Number.isInteger(v) && v > 0 ? await deps.repo.getVersion(idea.id, v) : null;
    if (!stored) throw new HTTPException(404, { message: `version ${raw} not found` });
    return c.json({ ...stored, summary: await summaryOf(stored, true) });
  });

  /** Full due-diligence report as a PDF, built from the stored version. No model call. */
  app.get("/ideas/:id/report.pdf", async (c) => {
    const idea = await ideaOr404(c.get("userId"), c.req.param("id"));
    const rawVersion = c.req.query("version");
    const v = rawVersion === undefined ? idea.currentVersion : /^\d{1,9}$/.test(rawVersion) ? Number(rawVersion) : 0;
    const stored = v > 0 ? await deps.repo.getVersion(idea.id, v) : null;
    if (!stored) throw new HTTPException(404, { message: rawVersion === undefined ? "no report yet" : `version ${rawVersion} not found` });
    const assessment = await assessmentOf(stored);
    const data = await buildReportPdf({
      ideaId: idea.id,
      raw: idea.raw,
      ...(idea.title ? { title: idea.title } : {}),
      ...(idea.summary ? { summary: idea.summary } : {}),
      report: stored.report,
      assessment,
      questions: deps.qa?.listQuestions(idea.id) ?? [],
    });
    const name = `${slugify(idea.title ?? ideaTitle(idea.raw))}-report-v${stored.report.version}.pdf`;
    return new Response(data, {
      headers: { "content-type": "application/pdf", "content-disposition": `attachment; filename="${name}"`, "x-content-type-options": "nosniff", "cache-control": "no-store" },
    });
  });

  app.get("/reports/:ideaId/diff", async (c) => {
    const idea = await ideaOr404(c.get("userId"), c.req.param("ideaId"));
    const parse = (name: string): number | null => {
      const raw = c.req.query(name);
      return raw !== undefined && /^[0-9]+$/.test(raw) && Number(raw) > 0 && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
    };
    const from = parse("from");
    const to = parse("to");
    const bad: string[] = [];
    if (from === null) bad.push("from must be a positive integer");
    if (to === null) bad.push("to must be a positive integer");
    if (from !== null && from === to) bad.push("from and to must differ");
    if (from === null || to === null || bad.length) throw new Rejection(422, `invalid diff request: ${bad.join("; ")}`, bad);
    const [a, b] = await Promise.all([deps.repo.getVersion(idea.id, from), deps.repo.getVersion(idea.id, to)]);
    if (!a) throw new HTTPException(404, { message: `version ${from} not found` });
    if (!b) throw new HTTPException(404, { message: `version ${to} not found` });
    const diff: ReportDiff = {
      ideaId: idea.id,
      from,
      to,
      ...diffReports({ report: a.report, overall: a.summary.overall }, { report: b.report, overall: b.summary.overall }),
    };
    return c.json(diff);
  });

  /** Version 1 is written once by the pipeline (system author). Later versions only via patches. */
  app.post("/reports/:ideaId/versions", async (c) => {
    if (!c.get("internal")) throw new Rejection(403, "only the pipeline may write whole report versions");
    const idea = await ideaOr404(c.get("userId"), c.req.param("ideaId"));
    if (idea.currentVersion !== 0) throw new HTTPException(409, { message: "report already initialised; send a patch" });
    const checked = checkReport(await readJson(c));
    if (!checked.ok) throw new Rejection(400, "invalid report", checked.violations);
    // New reports use the scoring model 2; every dimension starts unassessed (a persona or the founder setting a score marks it assessed).
    const report: Report = { ...checked.value, scoringModel: 2, dimensions: checked.value.dimensions.map((d) => ({ ...d, assessed: false })) };
    if (report.ideaId !== idea.id || report.version !== 1) throw new HTTPException(400, { message: "expected version 1 of this idea" });
    const stamped = report.findings.filter((f) => f.answer !== undefined).map((f) => `${f.id}: finding.answer is set by the API only`);
    if (stamped.length) throw new Rejection(422, "initial report carries finding.answer", stamped, "invalid");
    // The whole-report route skips the intake-only rule and the engine's list rules; only a patch may set the list.
    if (report.fitRequirements !== undefined) {
      const why = "fitRequirements is set by the intake persona only";
      throw new Rejection(422, why, [why], "invalid");
    }
    const assessment = await engineOr502(() => deps.engine.assess(report));
    await appendOr409(idea, {
      report,
      summary: { version: 1, author: "system:pipeline", reason: "Initial report", overall: assessment.overall, verdict: assessment.verdict, confidence: assessment.confidence, assessment, createdAt: now().toISOString() },
    });
    return c.json({ version: 1, overall: assessment.overall, verdict: assessment.verdict, confidence: assessment.confidence }, 201);
  });

  app.post("/reports/:ideaId/patches", async (c) => {
    const idea = await ideaOr404(c.get("userId"), c.req.param("ideaId"));
    const checked = checkPatch(await readJson(c));
    if (!checked.ok) throw new Rejection(400, "invalid patch", checked.violations);
    const patch: ReportPatch = checked.value;
    const author = patch.author;
    // finding.answer links a finding to an accepted founder answer and raises confidence: only this service sets it (qa-rules.ts).
    const stampedAnswers = patch.ops.flatMap((op) => (op.op === "addFinding" && op.finding.answer !== undefined ? [`addFinding ${op.finding.id}: finding.answer is set by the API only`] : []));
    if (stampedAnswers.length) throw new Rejection(422, `not permitted: ${stampedAnswers.join("; ")}`, stampedAnswers, "invalid");
    if ((author.kind === "persona" || author.kind === "system") && !c.get("internal")) {
      throw new Rejection(403, `${author.kind} patches are accepted from internal callers only`);
    }
    // Only Python sends the patch of a re-score run. Refused here, before the run's allow-list, which would end the run: its id is
    // readable from the questions route, so anyone else could burn its attempts.
    if (!c.get("internal") && isRescoreRun(author.runId)) throw new Rejection(403, "patches of a re-score run are accepted from internal callers only", undefined, "forbidden");
    const result = await applyPatch(idea, patch);
    // 200: a re-score whose move the score scale swallowed; the report stays at its version.
    return c.json(result, result.version === idea.currentVersion ? 200 : 201);
  });

  /* ---------- Q&A ---------- */
  const qaOr501 = (): QaRepo => {
    if (!deps.qa) throw new HTTPException(501, { message: "founder Q&A is not configured" });
    return deps.qa;
  };

  app.get("/ideas/:id/questions", async (c) => {
    const idea = await ideaOr404(c.get("userId"), c.req.param("id"));
    const latest = idea.currentVersion ? await deps.repo.getVersion(idea.id, idea.currentVersion) : null;
    const list: QuestionList = { ideaId: idea.id, questions: qaOr501().listQuestions(idea.id).map((q) => resolveDimensionKey(q, latest?.report)) };
    return c.json(list);
  });

  const answering = new Set<string>(); // question ids with an evaluation in flight
  app.post("/ideas/:id/answers", async (c) => {
    const idea = await ideaOr404(c.get("userId"), c.req.param("id"));
    const qa = qaOr501();
    if (!deps.answers) throw new HTTPException(501, { message: "answer evaluation is not wired yet (services/agents)" });
    const checked = checkAnswerRequest(await readJson(c));
    if (!checked.ok) throw new Rejection(400, "invalid answer", checked.violations);
    const { questionId, answer } = checked.value;
    const question = qa.getQuestion(idea.id, questionId);
    if (!question) throw new HTTPException(404, { message: `question ${questionId} not found` });
    if (question.status === "accepted") throw new HTTPException(409, { message: "question already accepted" });
    if (qa.attempts(idea.id, question.id) >= MAX_ANSWER_ATTEMPTS) throw new HTTPException(409, { message: "too many attempts" });
    if (!idea.currentVersion) throw new HTTPException(409, { message: "no report yet" });
    if (answering.has(question.id)) throw new HTTPException(409, { message: "an answer to this question is being evaluated" });
    answering.add(question.id);
    try {
      const latest = await deps.repo.getVersion(idea.id, idea.currentVersion);
      if (!latest) throw new HTTPException(409, { message: "no report yet" });
      let evaluated;
      try {
        evaluated = await deps.answers.evaluate({ ideaId: idea.id, question, answer, report: latest.report });
      } catch (e) {
        if (e instanceof EvaluatorError) throw new Rejection(502, e.message);
        throw e;
      }
      const verdict: AnswerVerdict = { ...evaluated.verdict, questionId: question.id };
      let version: number | undefined;
      let patchError: string | undefined;
      if (evaluated.patch && verdict.verdict !== "rejected") {
        // The report may have moved while the model was thinking: rebase onto the current version (like the orchestrator).
        const current = (await deps.repo.getIdea(idea.userId, idea.id)) ?? idea;
        try {
          const base = await deps.repo.getVersion(idea.id, current.currentVersion);
          if (!base) throw new HTTPException(409, { message: "no report yet" });
          const clean = sanitizeEvaluatorPatch(base.report, question, verdict.verdict, qa.attempts(idea.id, question.id) + 1, evaluated.patch.ops);
          if (clean.rejected.length) throw new Rejection(422, "answer patch contains operations outside the allow-list", clean.rejected);
          if (clean.duplicates.length) throw new Rejection(409, "duplicate finding id (patch already applied?)", clean.duplicates);
          if (clean.ops.length) {
            const proposed = { ...evaluated.patch, ops: clean.ops, ideaId: idea.id, baseVersion: current.currentVersion, author: { kind: "persona" as const, id: question.by } };
            const patchOk = checkPatch(proposed);
            if (!patchOk.ok) throw new Rejection(400, "invalid patch", patchOk.violations);
            version = (await applyPatch(current, patchOk.value)).version;
            verdict.patchVersion = version;
          }
        } catch (e) {
          if (!(e instanceof HTTPException)) throw e;
          patchError = e instanceof Rejection && e.violations?.length ? `${e.message} (${e.violations.join("; ")})`.slice(0, 600) : e.message.slice(0, 600);
        }
      }
      const record: AnswerRecord = { answer, answeredAt: now().toISOString(), verdict };
      // A patch that failed to apply must not close the question: keep it answerable.
      const status: Question["status"] = patchError ? "answered" : verdict.verdict === "accepted" ? "accepted" : verdict.verdict === "rejected" ? "rejected" : "answered";
      const updated = qa.recordAnswer(idea.id, question.id, record, status);
      if (!updated) throw new HTTPException(409, { message: "question already accepted" });
      const after = (await deps.repo.getIdea(idea.userId, idea.id)) ?? idea;
      const reportNow = after.currentVersion ? (await deps.repo.getVersion(idea.id, after.currentVersion))?.report : undefined;
      // A bounded re-score of the answer's dimension; a failure to start it never fails the answer.
      // The new answer replaces the old verdict, so the old re-score state goes. Unless this question's own run is still in
      // flight: that state stays (and is the reply) rather than being overwritten by a busy failure.
      const current = qa.getQuestion(idea.id, question.id)?.rescore;
      const inFlight = current?.status === "running";
      if (!inFlight) qa.clearRescore(idea.id, question.id);
      else if (current.runId) deps.rescore?.noteNewerAnswer(current.runId, reportNow !== undefined && hasAnswerFinding(reportNow, question.id, qa.attempts(idea.id, question.id)));
      let rescore: Rescore | undefined;
      if (deps.rescore && reportNow && !inFlight) {
        try {
          rescore = await deps.rescore.trigger({ userId: idea.userId, ideaId: idea.id, question: updated, report: reportNow, verdict: verdict.verdict, patchError });
        } catch (e) {
          console.warn(JSON.stringify({ level: "warn", msg: "rescore trigger failed", err: e instanceof Error ? e.name : "unknown" }));
        }
      }
      const stored = qa.getQuestion(idea.id, question.id) ?? updated;
      const reply: AnswerResponse = { verdict, question: resolveDimensionKey(stored, reportNow), ...(version !== undefined ? { version } : {}), ...(patchError ? { patchError } : {}), ...(stored.rescore ? { rescore: stored.rescore } : {}) };
      return c.json(reply);
    } finally {
      answering.delete(question.id);
    }
  });

  /** Starts the re-score again for an answered question (the founder's Retry). Reads the latest report. */
  app.post("/ideas/:id/questions/:qid/rescore", async (c) => {
    const idea = await ideaOr404(c.get("userId"), c.req.param("id"));
    const qa = qaOr501();
    if (!deps.rescore) throw new HTTPException(501, { message: "re-score is not configured" });
    const latest = idea.currentVersion ? await deps.repo.getVersion(idea.id, idea.currentVersion) : null;
    // Read after the await: nothing below yields before the run is registered, so the question cannot change under these checks.
    const question = qa.getQuestion(idea.id, c.req.param("qid"));
    if (!question) throw new HTTPException(404, { message: `question ${c.req.param("qid")} not found` });
    const v = question.answer?.verdict?.verdict;
    // 409 bodies carry a machine `code` (qa.schema.json RescoreRefusalCode).
    const conflict = (code: RescoreRefusalCode, message: string) => new Rejection(409, message, undefined, code);
    if (answering.has(question.id)) throw conflict("answering", "a new answer to this question is being evaluated");
    if (v !== "accepted" && v !== "partial") throw conflict("not_accepted", "only an accepted or partial answer can be re-scored");
    if (!latest) throw new HTTPException(409, { message: "no report yet" });
    if (latest.report.scoringModel !== 2) throw new Rejection(422, "legacy reports cannot be re-scored", ["report predates scoring model 2"]);
    if (question.rescore?.status === "running") throw conflict("running", "a re-score is already running for this question");
    // An answer may move a score once: only a failed re-score can be retried.
    const was = question.rescore?.status;
    if (was !== "failed") {
      const why = was === "done" ? "already re-checked: this answer has been weighed" : was === "unchanged" ? "nothing new to weigh: the re-score found no change" : "not applicable: this answer has no failed re-score to retry";
      throw conflict("not_failed", why);
    }
    const attempts = question.rescore?.attempts ?? 0;
    if (attempts >= MAX_RESCORE_ATTEMPTS) throw conflict("attempts", `re-score attempts reached ${MAX_RESCORE_ATTEMPTS}`);
    const plan = rescorePlan(question, latest.report);
    if ("unresolved" in plan) throw conflict("no_dimension", "the question has no dimension to re-score");
    if ("skip" in plan && plan.skip === "unassessed") throw conflict("unassessed", "the dimension has no score yet, so there is nothing to adjust");
    if (!hasAnswerFinding(latest.report, question.id, qa.attempts(idea.id, question.id))) throw conflict("no_finding", "the answer added no finding; there is nothing new to weigh");
    const rescore = await deps.rescore.start(idea.userId, idea.id, question, latest.report, attempts);
    return c.json({ rescore }, 202);
  });

  /* ---------- stage gates, stage artefacts and launch export (stages.ts) ---------- */
  registerStageRoutes(app, {
    repo: deps.repo,
    assessmentOf,
    stages: deps.stages,
    generator: deps.generator,
    qa: deps.qa,
    now,
    ideaOr404,
    readBody: objectBody,
    fail: (status, message, violations) => {
      throw new Rejection(status, message, violations);
    },
  });

  app.onError((err, c) => {
    if (err instanceof Rejection) return jsonError(err.status, err.message, err.violations, err.code);
    if (err instanceof HTTPException) return jsonError(err.status, err.message);
    if (err instanceof ConflictError) return jsonError(409, err.message);
    console.error(JSON.stringify({ level: "error", msg: err.message, name: err.name }));
    return jsonError(500, "internal");
  });

  async function applyPatch(idea: Idea, patch: ReportPatch) {
    if (patch.ideaId !== idea.id) throw new HTTPException(400, { message: "patch.ideaId mismatch" });
    if (patch.baseVersion !== idea.currentVersion) {
      throw new Rejection(409, `stale baseVersion ${patch.baseVersion}; current is ${idea.currentVersion}`);
    }
    const base = await deps.repo.getVersion(idea.id, idea.currentVersion);
    if (!base) throw new HTTPException(409, { message: "no report yet" });
    const rescoreRun = isRescoreRun(patch.author.runId) ? patch.author.runId : undefined;
    if (rescoreRun) {
      // A re-score run may do exactly one thing (rescore.ts); an unknown run id (API restarted) may do nothing.
      const allowed = deps.rescore?.authorize(base.report, patch, rescoreRun) ?? { ok: false as const, reason: "re-score is not configured", unknownRun: true };
      if (!allowed.ok) throw new Rejection(403, `not permitted: ${allowed.reason}`, [allowed.reason], "forbidden");
    }
    try {
      return await applyChecked(idea, patch, base, rescoreRun);
    } catch (e) {
      // Any other refusal of a re-score patch (ownership, grounding, engine) is kept for the run's outcome.
      // The reason first: clearApplying may end the run, and the outcome carries it.
      if (rescoreRun && e instanceof Rejection && e.status !== 409) deps.rescore?.noteRefused(rescoreRun, e.violations?.length ? e.violations.join("; ") : e.message);
      if (rescoreRun) deps.rescore?.clearApplying(rescoreRun);
      throw e;
    }
  }

  async function applyChecked(idea: Idea, patch: ReportPatch, base: NonNullable<Awaited<ReturnType<Repo["getVersion"]>>>, rescoreRun: string | undefined) {
    let denied: string[];
    switch (patch.author.kind) {
      case "persona":
        denied = ownershipViolations(base.report, patch);
        break;
      case "founder":
        denied = founderViolations(base.report, patch);
        break;
      case "system":
        denied = systemViolations(patch);
        break;
      default:
        throw new Rejection(400, "unknown author.kind", ["author.kind must be persona, founder or system"]);
    }
    if (denied.length) throw new Rejection(403, `not permitted: ${denied.join("; ")}`, denied, "forbidden");
    const problems = groundingViolations(base.report, patch);
    if (problems.length) {
      // a persona's manual score is a malformed score op ("invalid"); everything else is missing grounding
      const manualOnly = problems.every((p) => p.startsWith("personas cannot set manual scores"));
      throw new Rejection(422, `ungrounded patch: ${problems.join("; ")}`, problems, manualOnly ? "invalid" : "ungrounded");
    }
    const res = await engineOr502(() => deps.engine.applyPatch(base.report, patch));
    const adjusted = rescoreRun && patch.ops[0]?.op === "adjustScore" ? patch.ops[0].dimension : undefined;
    const scoreIn = (r: Report) => r.dimensions.find((d) => d.key === adjusted)?.score;
    const before = scoreIn(base.report);
    const after = scoreIn(res.report);
    if (rescoreRun && before !== undefined && before === after) {
      // The engine clamped the whole move (a 10 raised, a 1 lowered): nothing to write, and "moved from 10 to 10" would be untrue.
      const { verdict, confidence } = await assessmentOf(base);
      deps.rescore?.noteStayed(rescoreRun, before);
      return { version: idea.currentVersion, overallBefore: res.overallBefore, overallAfter: res.overallBefore, verdictBefore: res.verdictBefore, verdictAfter: verdict, confidenceAfter: confidence, changed: [] };
    }
    const version = idea.currentVersion + 1;
    const report = { ...res.report, version, createdAt: now().toISOString() };
    const a = res.assessment;
    await appendOr409(idea, {
      report,
      patch,
      summary: { version, author: `${patch.author.kind}:${patch.author.id}`, reason: patch.reason, overall: a.overall, verdict: a.verdict, confidence: a.confidence, assessment: a, createdAt: report.createdAt },
    });
    if (rescoreRun && before !== undefined && after !== undefined) deps.rescore?.noteApplied(rescoreRun, { fromVersion: idea.currentVersion, toVersion: version, scoreBefore: before, scoreAfter: after });
    if (deps.events && patch.author.runId) {
      // API_SEQ_BASE keeps API events after the producing run's own events
      const seq = new Sequencer(patch.author.runId, API_SEQ_BASE + version);
      await deps.events
        .publish(patch.author.runId, [seq.next({ type: "report.version.created", ideaId: idea.id, version, overallBefore: res.overallBefore, overallAfter: res.overallAfter, verdictBefore: res.verdictBefore, verdictAfter: a.verdict, confidenceAfter: a.confidence, changed: res.changed })])
        .catch((e: Error) => console.warn(JSON.stringify({ level: "warn", msg: "event publish failed", err: e.message })));
    }
    return { version, overallBefore: res.overallBefore, overallAfter: res.overallAfter, verdictBefore: res.verdictBefore, verdictAfter: a.verdict, confidenceAfter: a.confidence, changed: res.changed };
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

/** Engine codes that mean the engine itself failed; every other code is a rejected patch (422). */
const ENGINE_FAULTS = new Set(["engine_crash", "engine_unavailable", "engine_empty", "bad_call"]);

/** `storedInput`: the engine was given a report we already stored, so bad_input is our fault (502), not the caller's. */
async function engineOr502<T>(fn: () => Promise<T>, storedInput = false): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof EngineError) {
      const status: 409 | 422 | 502 = e.code === "stale" ? 409 : ENGINE_FAULTS.has(e.code) || (storedInput && e.code === "bad_input") ? 502 : 422;
      throw new Rejection(status, `engine: ${e.message}`, [`${e.code}: ${e.message}`], e.code);
    }
    throw e;
  }
}

function jsonError(status: number, error: string, violations?: string[], code?: string): Response {
  return new Response(JSON.stringify({ error, ...(code ? { code } : {}), ...(violations ? { violations } : {}) }), { status, headers: { "content-type": "application/json" } });
}
