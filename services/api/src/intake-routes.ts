import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { IdeaBrief, IntakeAnswer, IntakeExchange, IntakeField, IntakeQuestion, IntakeState, PartialScenario } from "@mye/contracts";
import { IdeaIntakeError, type IdeaIntake } from "./idea-intake.js";
import type { Repo } from "./repo.js";
import type { Idea, IntakeRecord } from "./types.js";
import { checkIntakeAnswerRequest } from "./validate.js";

export const MAX_INTAKE_QUESTIONS = 8;
const COUNTRY = /^[A-Z]{2}$/;

interface IntakeEnv {
  Variables: { userId: string; internal: boolean };
}

export interface IntakeCtx {
  repo: Repo;
  intake?: IdeaIntake | undefined;
  ideaOr404: (userId: string, ideaId: string) => Promise<Idea>;
  /** Parsed JSON body; null when the body is empty. Throws a 400 on invalid JSON. */
  readOptionalBody: (c: { req: { text: () => Promise<string> } }) => Promise<unknown>;
  fail: (status: 400 | 403 | 409 | 422 | 502, message: string, violations?: string[]) => never;
  error: (status: number, message: string) => Response;
  /** Idea ids with a model turn in flight (shared with the scenario patch). */
  running: Set<string>;
}

const answered = (r: IntakeRecord): IntakeExchange[] => r.exchanges.filter((e) => e.answer !== undefined);
const pendingOnly = (r: IntakeRecord): IntakeExchange[] => r.exchanges.filter((e) => e.answer === undefined);

/** Per-question rules for one answer; returns the violations (empty = fine). */
export function answerViolations(q: IntakeQuestion, a: IntakeAnswer): string[] {
  const out: string[] = [];
  const sel = a.selected;
  const values = new Set(q.options.map((o) => o.value));
  if (q.kind === "country") {
    if (!sel || sel.length !== 1 || !COUNTRY.test(sel[0] ?? "")) out.push(`${q.id}: country needs exactly one selected code matching ^[A-Z]{2}$`);
    if (a.text !== undefined) out.push(`${q.id}: country takes no text`);
    return out;
  }
  if (q.kind === "text") {
    if (sel !== undefined) out.push(`${q.id}: a text question takes no selected values`);
    return out;
  }
  if (q.kind === "single" && sel && sel.length > 1) out.push(`${q.id}: single allows at most one selected value`);
  for (const v of sel ?? []) if (!values.has(v)) out.push(`${q.id}: "${v.slice(0, 40)}" is not one of the options`);
  if (a.text !== undefined && !q.allowOther) out.push(`${q.id}: free text is not allowed for this question`);
  return out;
}

export function stateOf(idea: Idea, rec: (IntakeRecord & { missing?: IntakeField[] }) | null): IntakeState {
  const exchanges = rec?.exchanges ?? [];
  return {
    ideaId: idea.id,
    status: idea.intakeStatus ?? "none",
    brief: idea.brief ?? {},
    scenario: idea.scenario ?? {},
    missing: rec?.missing ?? [],
    exchanges,
    asked: exchanges.length,
    maxQuestions: MAX_INTAKE_QUESTIONS,
    ...(rec?.note ? { note: rec.note } : {}),
  };
}

type Rec = IntakeRecord & { missing?: IntakeField[] };

export function registerIntakeRoutes(app: Hono<IntakeEnv, any, any>, ctx: IntakeCtx): void {
  const { repo, fail, running } = ctx;

  app.get("/ideas/:id/intake", async (c) => {
    const idea = await ctx.ideaOr404(c.get("userId"), c.req.param("id"));
    return c.json(stateOf(idea, await repo.getIntake(idea.userId, idea.id)));
  });

  app.post("/ideas/:id/intake", async (c) => {
    const idea0 = await ctx.ideaOr404(c.get("userId"), c.req.param("id"));
    if (!ctx.intake) throw new HTTPException(501, { message: "idea intake is not configured" });
    const raw = await ctx.readOptionalBody(c);
    const checked = checkIntakeAnswerRequest(raw ?? {});
    if (!checked.ok) return fail(422, `invalid intake request: ${checked.violations.join("; ")}`, checked.violations);
    const { answers = [], finish = false, restart = false } = checked.value;
    if (running.has(idea0.id)) throw new HTTPException(409, { message: "an intake turn is already running for this idea" });
    running.add(idea0.id);
    try {
      return await handle(idea0, answers as IntakeAnswer[], finish, restart);
    } finally {
      running.delete(idea0.id);
    }

    async function handle(idea: Idea, answersIn: IntakeAnswer[], fin: boolean, again: boolean) {
      const userId = idea.userId;
      let rec: Rec = again ? { exchanges: [] } : ((await repo.getIntake(userId, idea.id)) ?? { exchanges: [] });
      let status = again ? null : (idea.intakeStatus ?? null);
      let brief: IdeaBrief | null = again ? null : (idea.brief ?? null);
      let scenario: PartialScenario | null = again ? null : (idea.scenario ?? null);

      // Validate every answer against the stored question before changing anything.
      const bad: string[] = [];
      for (const a of answersIn) {
        const ex = rec.exchanges.find((e) => e.question.id === a.questionId);
        if (!ex) bad.push(`${a.questionId}: no such question`);
        else bad.push(...answerViolations(ex.question, a));
      }
      if (bad.length) fail(422, `invalid answers: ${bad.join("; ")}`, bad);

      const mustRun = again || answersIn.length > 0 || fin || status === null || rec.dirty === true;
      if (!mustRun) return c.json(stateOf(idea, rec));

      for (const a of answersIn) {
        const ex = rec.exchanges.find((e) => e.question.id === a.questionId);
        if (ex) ex.answer = a; // a repeated answer replaces the earlier one (an edit)
      }
      // A report exists: its scenario is where the intake starts.
      if (!scenario && idea.currentVersion > 0) {
        const v = await repo.getVersion(idea.id, idea.currentVersion);
        if (v) scenario = { market: v.report.scenario.market, funding: v.report.scenario.funding };
      }
      rec = { ...rec, dirty: true };
      // Edited answers invalidate a ready brief until the turn completes: a failed turn must not leave it startable.
      if (answersIn.length > 0) status = "ask";
      await repo.saveIntake(userId, idea.id, { status, brief, scenario, record: rec });

      let res;
      try {
        res = await ctx.intake!.turn({ raw: idea.raw, scenario: scenario ?? {}, brief: brief ?? {}, exchanges: answered(rec), finish: fin });
      } catch (e) {
        const code = e instanceof IdeaIntakeError ? e.status : 502;
        console.warn(JSON.stringify({ level: "warn", msg: "idea intake failed", status: code }));
        return ctx.error(code, "idea intake failed");
      }
      const done = answered(rec);
      const ids = new Set(done.map((e) => e.question.id));
      const next = res.status === "ready" ? [] : res.questions;
      // `unclear` without questions is the hard limit: the note tells the founder to start over.
      if ((res.status === "ask" && next.length === 0) || next.some((q) => ids.has(q.id))) {
        console.warn(JSON.stringify({ level: "warn", msg: "idea intake failed", status: 502, reason: "bad question set" }));
        return ctx.error(502, "idea intake failed");
      }
      status = res.status;
      brief = res.brief;
      scenario = { ...(scenario ?? {}), ...res.scenario };
      rec = { exchanges: [...done, ...next.map((question) => ({ question }))], missing: res.missing, ...(res.note ? { note: res.note } : {}) };
      await repo.saveIntake(userId, idea.id, { status, brief, scenario, record: rec });
      const saved = (await repo.getIdea(userId, idea.id)) ?? idea;
      return c.json(stateOf(saved, rec));
    }
  });
}

/** After a scenario patch: drops pending market/funding questions that are now answered; a non-ready intake left without a question is marked dirty. */
export async function reconcileIntake(repo: Repo, idea: Idea, patched: PartialScenario = {}): Promise<void> {
  const rec = (await repo.getIntake(idea.userId, idea.id)) as Rec | null;
  if (!rec) return;
  const set = (f: string) => (f === "market" ? idea.scenario?.market : f === "funding" ? idea.scenario?.funding : undefined) !== undefined;
  // The latest answered exchange of a patched field must agree with the patch, or the next turn would re-apply the old answer.
  let rewrote = false;
  for (const f of ["market", "funding"] as const) {
    const value = patched[f];
    if (value === undefined) continue;
    const ex = [...rec.exchanges].reverse().find((e) => e.answer !== undefined && e.question.field === f);
    if (ex) {
      ex.answer = { questionId: ex.question.id, selected: [value] };
      rewrote = true;
    }
  }
  const keep = rec.exchanges.filter((e) => e.answer !== undefined || !(e.question.field === "market" || e.question.field === "funding") || !set(e.question.field));
  if (keep.length === rec.exchanges.length && !rewrote) return;
  const next: Rec = { ...rec, exchanges: keep };
  if (keep.length !== rec.exchanges.length && idea.intakeStatus !== "ready" && pendingOnly(next).length === 0) next.dirty = true;
  await repo.saveIntake(idea.userId, idea.id, { status: idea.intakeStatus ?? null, brief: idea.brief ?? null, scenario: idea.scenario ?? null, record: next });
}
