import { randomBytes } from "node:crypto";
import type {
  PersonaId,
  Question,
  Report,
  ReportPatch,
  Rescore,
  RescoreRequest,
  RunEvent,
} from "@mye/contracts";
import type { QaRepo } from "./qa-repo.js";
import { resolveDimensionKey } from "./qa-rules.js";
import type { RunRecord } from "./repo-sqlite.js";

/** Re-score after a founder answer (ADR-0002, "Re-score after an answer"). The API stays the only report writer: this module starts the run, polices its patch and records the outcome. */
export const RESCORE_TIMEOUT_MS = 120_000;
export const MAX_RESCORE_ATTEMPTS = 3;
/** RescoreRequest.answers maxItems */
const MAX_ANSWERS = 5;
/** Largest move, up or down, when every answer sent to the run is partial. The contract allows 2 otherwise. */
const PARTIAL_MAX_DELTA = 1;
const NOTE_MAX = 200;
const RESCORE_RUN_PREFIX = "rescore-";
export const isRescoreRun = (runId: string | undefined): runId is string => runId?.startsWith(RESCORE_RUN_PREFIX) === true;

/** Python refused or failed to start the run. `status` is the HTTP status when there was one (429 = at the run limit). */
export class RescoreClientError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

/** `run.error` codes of the events contract (the relay rejects any other). `busy` is not one: it exists only as a Rescore failReason. */
export type RunErrorCode = Extract<RunEvent, { type: "run.error" }>["code"];

/** The Python side of the re-score (`POST /internal/answers/rescore`). Tests stub it. */
export interface RescoreClient {
  /** Resolves on 202. Throws RescoreClientError otherwise. */
  start(req: RescoreRequest): Promise<void>;
  /** Best effort: asks the run to stop. Resolves true when Python acknowledged. */
  cancel(runId: string): Promise<boolean>;
}

export interface HttpRescoreClientOptions {
  agentsUrl: string;
  internalToken: string | undefined;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export function httpRescoreClient(opts: HttpRescoreClientOptions): RescoreClient {
  const doFetch = opts.fetch ?? fetch;
  const base = opts.agentsUrl.replace(/\/$/, "");
  const headers = (): Record<string, string> => ({
    "content-type": "application/json",
    ...(opts.internalToken ? { authorization: `Bearer ${opts.internalToken}` } : {}),
  });
  return {
    async start(req) {
      let res: Response;
      try {
        res = await doFetch(`${base}/internal/answers/rescore`, {
          method: "POST",
          headers: headers(),
          body: JSON.stringify(req),
          signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
        });
      } catch {
        throw new RescoreClientError("rescore route unreachable");
      }
      // Status only in the log: the body holds the founder's answers.
      if (res.status !== 202) {
        await res.body?.cancel().catch(() => undefined);
        console.warn(JSON.stringify({ level: "warn", msg: "rescore start refused", status: res.status }));
        throw new RescoreClientError(`rescore route returned ${res.status}`, res.status);
      }
      await res.body?.cancel().catch(() => undefined);
    },
    async cancel(runId) {
      try {
        const res = await doFetch(`${base}/v1/runs/${encodeURIComponent(runId)}/cancel`, {
          method: "POST",
          headers: headers(),
          signal: AbortSignal.timeout(10_000),
        });
        await res.body?.cancel().catch(() => undefined);
        return res.ok;
      } catch {
        return false;
      }
    },
  };
}

export interface RescoreDeps {
  qa: QaRepo;
  runs: { putRun(run: RunRecord): void; /** Closes rescore runs left open by a previous process; returns how many. */ failOpenRescoreRuns?(code: RunErrorCode, message: string, at: string): number };
  client: RescoreClient;
  now?: () => Date;
  /** Injected timers (tests drive the 120 s timeout by hand). */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  timeoutMs?: number;
  /** `rescore-<12 hex>` suffix source (tests). */
  newHex?: () => string;
  /** Ends a run Python could not be asked to cancel: a synthetic run.error so its record and stream close. */
  failRun?: (runId: string, code: RunErrorCode, message: string) => void;
}

type TerminalEvent = Extract<RunEvent, { type: "run.done" | "run.error" }>;

type Outcome = Pick<Rescore, "status" | "skipReason" | "failReason" | "note" | "fromVersion" | "toVersion" | "scoreBefore" | "scoreAfter">;

interface Entry {
  runId: string;
  userId: string;
  ideaId: string;
  dimension: string;
  persona: PersonaId;
  /** the question whose Rescore this run reports into */
  questionId: string;
  /** findings added by the answers sent to this run (exactly the `findingIds` posted to Python): one of them must back the move */
  sentFindingIds: Set<string>;
  /** verdict of each answer sent to this run: partial answers alone move the score by at most PARTIAL_MAX_DELTA */
  sentVerdicts: ("accepted" | "partial")[];
  /** the answer attempt of `questionId` the run was given: an answer recorded later is not weighed by this run */
  attempt: number;
  /** `questionId` was answered again while the run was in flight: did that newer answer add a finding? */
  newerAnswerFound?: boolean;
  /** other questions whose (not yet weighed) answers the run was given, each with the attempt it was given */
  others: { questionId: string; attempt: number }[];
  applied?: { fromVersion: number; toVersion: number; scoreBefore: number; scoreAfter: number };
  /** `done` is already stored on `questionId`: an answer given from then on has its own state, which this run leaves alone */
  recorded?: boolean;
  /** the run's patch was weighed but the score scale (1 to 10) swallowed the whole move: no version was written */
  stayed?: { scoreBefore: number; scoreAfter: number };
  /** the last patch of this run the API refused (shown as rejected, with this detail, when the run ends without a version) */
  refused?: string;
  /** a patch passed the allow-list and is being applied (the timer must not end the run now) */
  applying?: boolean;
  /** the run's terminal event, when it arrived while the patch was being applied: it is judged when the apply ends */
  ended?: TerminalEvent;
  /** the 120 s timer fired while the patch was being applied: the run ends when the apply does */
  timedOut?: boolean;
  timer: unknown;
}

export type Skip = NonNullable<Rescore["skipReason"]>;

/** What the report says about re-scoring this question: a skip reason, or the dimension and the persona that owns it. */
export function rescorePlan(question: Question, report: Report): { skip: Skip; dimensionKey: string } | { dimensionKey: string; persona: PersonaId } | { unresolved: true } {
  const key = resolveDimensionKey(question, report).dimensionKey;
  const dim = key === undefined ? undefined : report.dimensions.find((d) => d.key === key);
  // No dimension to name: there is nothing to report on the question (no rescore entry at all).
  if (!dim) return { unresolved: true };
  if (report.scoringModel !== 2) return { skip: "legacy-report", dimensionKey: dim.key };
  // the engine refuses adjustScore on a dimension nobody has scored yet
  if (dim.assessed === false) return { skip: "unassessed", dimensionKey: dim.key };
  if (dim.manual) return { skip: "manual-score", dimensionKey: dim.key };
  return { dimensionKey: dim.key, persona: dim.owner };
}

/** Ids of the findings stamped by the question's latest answer attempt (ids end in `-<attempt>-<n>`, see qa-rules). Earlier attempts were already weighed. */
export const latestAnswerFindingIds = (report: Report, questionId: string, attempt: number): string[] =>
  report.findings.filter((f) => f.answer?.questionId === questionId && f.id.split("-").at(-2) === String(attempt)).map((f) => f.id);

/** True when the question's latest answer attempt added a finding (otherwise there is nothing new to weigh). */
export const hasAnswerFinding = (report: Report, questionId: string, attempt: number): boolean => latestAnswerFindingIds(report, questionId, attempt).length > 0;

export type AuthorizeResult = { ok: true } | { ok: false; reason: string; unknownRun: boolean };
export const ONE_PATCH = "a re-score run may apply one patch";

export class RescoreService {
  private readonly byRun = new Map<string, Entry>();
  private readonly busy = new Map<string, string>(); // ideaId:dimension -> runId
  private readonly now: () => Date;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (h: unknown) => void;
  private readonly timeoutMs: number;
  private readonly newHex: () => string;

  constructor(private readonly deps: RescoreDeps) {
    this.now = deps.now ?? (() => new Date());
    this.setTimer =
      deps.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref();
        return t;
      });
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as NodeJS.Timeout));
    this.timeoutMs = deps.timeoutMs ?? RESCORE_TIMEOUT_MS;
    this.newHex = deps.newHex ?? (() => randomBytes(6).toString("hex"));
  }

  /** Runs in flight (tests). */
  get inFlight(): number {
    return this.byRun.size;
  }

  /** At API start: no run survives a restart. */
  sweep(): number {
    this.deps.runs.failOpenRescoreRuns?.("internal", "the API restarted", this.now().toISOString());
    return this.deps.qa.failRunningRescores();
  }

  /**
   * After an answer was evaluated and stored. Returns undefined when the answer does not qualify (rejected verdict or a failed evaluator patch):
   * those carry no re-score state at all.
   */
  async trigger(input: {
    userId: string;
    ideaId: string;
    question: Question;
    report: Report;
    verdict: string;
    patchError?: string | undefined;
  }): Promise<Rescore | undefined> {
    if ((input.verdict !== "accepted" && input.verdict !== "partial") || input.patchError) return undefined;
    return this.start(input.userId, input.ideaId, input.question, input.report, 0);
  }

  /** Decides skip / busy / run and returns the stored state. Never throws for Python failures. */
  async start(
    userId: string,
    ideaId: string,
    question: Question,
    report: Report,
    attemptsSoFar: number,
  ): Promise<Rescore | undefined> {
    const plan = rescorePlan(question, report);
    if ("unresolved" in plan) return undefined;
    if ("skip" in plan)
      return this.store(ideaId, question.id, {
        status: "skipped",
        dimensionKey: plan.dimensionKey,
        attempts: attemptsSoFar,
        skipReason: plan.skip,
      });
    const { dimensionKey, persona } = plan;
    // The allow-list would refuse any change from an answer that added no finding: no run, no model call.
    if (!hasAnswerFinding(report, question.id, this.deps.qa.attempts(ideaId, question.id))) return this.store(ideaId, question.id, { status: "unchanged", dimensionKey, attempts: attemptsSoFar });
    const busyKey = `${ideaId}:${dimensionKey}`;
    if (this.busy.has(busyKey))
      return this.store(ideaId, question.id, {
        status: "failed",
        dimensionKey,
        attempts: attemptsSoFar,
        failReason: "busy",
      });

    const answers = this.answersFor(ideaId, dimensionKey, question, report);
    const runId = `${RESCORE_RUN_PREFIX}${this.newHex()}`;
    const attempts = attemptsSoFar + 1;
    const entry: Entry = {
      runId,
      userId,
      ideaId,
      dimension: dimensionKey,
      persona,
      questionId: question.id,
      sentFindingIds: new Set(answers.flatMap((a) => a.findingIds)),
      sentVerdicts: answers.map((a) => a.verdict),
      attempt: this.deps.qa.attempts(ideaId, question.id),
      others: answers.slice(1).map((a) => ({ questionId: a.questionId, attempt: this.deps.qa.attempts(ideaId, a.questionId) })),
      timer: undefined,
    };
    this.byRun.set(runId, entry);
    this.busy.set(busyKey, runId);
    const t = this.now().toISOString();
    let runStored = false;
    try {
      this.deps.runs.putRun({
        id: runId,
        ideaId,
        userId,
        state: "queued",
        status: { kind: "rescore", dimensionKey, questionId: question.id },
        createdAt: t,
        updatedAt: t,
      });
      runStored = true;
      this.store(ideaId, question.id, { status: "running", dimensionKey, runId, attempts });
    } catch (e) {
      // No timer yet: without this the dimension would stay busy until a restart.
      this.byRun.delete(runId);
      this.busy.delete(busyKey);
      if (runStored) this.deps.failRun?.(runId, "internal", "rescore start failed");
      throw e;
    }
    entry.timer = this.setTimer(() => this.onTimeout(entry), this.timeoutMs);

    try {
      await this.deps.client.start({
        ideaId,
        runId,
        persona,
        dimensionKey,
        answers: answers as RescoreRequest["answers"],
      });
    } catch (e) {
      const busy = e instanceof RescoreClientError && e.status === 429;
      // Nothing is running in Python: no cancel. The run record is closed here.
      this.finish(
        entry,
        { status: "failed", failReason: busy ? "busy" : "provider" },
        {
          // At the run limit no model was asked: the attempt is given back.
          ...(busy ? { attempts: attemptsSoFar } : {}),
          closeRun: {
            code: "provider",
            message: busy ? "agents at run limit" : "rescore start failed",
          },
        },
      );
    }
    // events may already have ended the run; the stored state is the truth
    return (
      this.deps.qa.getQuestion(ideaId, question.id)?.rescore ?? {
        status: "failed",
        dimensionKey,
        attempts,
        failReason: "provider",
      }
    );
  }

  /**
   * Accepted or partial answers of this dimension whose latest attempt added a finding (the latest five, the triggering one always
   * included), with those findings. An answer without one gives the run nothing to weigh, so it is neither sent nor marked weighed.
   */
  private answersFor(ideaId: string, dimensionKey: string, question: Question, report: Report) {
    const qualifies = (q: Question) =>
      (q.answer?.verdict?.verdict === "accepted" || q.answer?.verdict?.verdict === "partial") &&
      resolveDimensionKey(q, report).dimensionKey === dimensionKey;
    const others = this.deps.qa
      .listQuestions(ideaId)
      // answers already weighed (a done or unchanged re-score) are not sent again; failed or never-run ones are
      .filter((q) => q.id !== question.id && qualifies(q) && q.rescore?.status !== "done" && q.rescore?.status !== "unchanged" && hasAnswerFinding(report, q.id, this.deps.qa.attempts(ideaId, q.id)))
      .sort((a, b) => (a.answer!.answeredAt < b.answer!.answeredAt ? 1 : -1))
      .slice(0, MAX_ANSWERS - 1);
    return [question, ...others].map((q) => ({
      questionId: q.id,
      question: q.question,
      answer: q.answer!.answer,
      verdict: q.answer!.verdict!.verdict as "accepted" | "partial",
      findingIds: latestAnswerFindingIds(report, q.id, this.deps.qa.attempts(ideaId, q.id)),
    }));
  }

  /** Allow-list for a patch whose author.runId is a rescore run. A refusal of a known run also fails the run. */
  authorize(report: Report, patch: ReportPatch, runId: string): AuthorizeResult {
    const entry = this.byRun.get(runId);
    if (!entry)
      return {
        ok: false,
        reason: `unknown rescore run ${runId} (the API restarted or the run ended)`,
        unknownRun: true,
      };
    // One patch per run: a retried POST whose first reply was lost must not move the score twice. The run itself is not failed.
    if (entry.applying || entry.applied || entry.stayed) return { ok: false, reason: ONE_PATCH, unknownRun: false };
    const refuse = (reason: string): AuthorizeResult => {
      this.fail(entry, reason, true);
      return { ok: false, reason, unknownRun: false };
    };
    if (patch.ideaId !== entry.ideaId) return refuse(`run ${runId} belongs to another idea`);
    if (patch.author.kind !== "persona" || patch.author.id !== entry.persona)
      return refuse(`a re-score patch must be authored by persona ${entry.persona}`);
    if (patch.ops.length !== 1) return refuse("a re-score patch must contain exactly one op");
    const op = patch.ops[0]!;
    if (op.op !== "adjustScore") return refuse(`a re-score patch may only adjustScore, not ${op.op}`);
    if (op.dimension !== entry.dimension)
      return refuse(`a re-score of ${entry.dimension} may not adjust ${op.dimension}`);
    if (Math.abs(op.delta) > PARTIAL_MAX_DELTA && entry.sentVerdicts.every((v) => v === "partial"))
      return refuse(`partial answers alone may move a score by at most ${PARTIAL_MAX_DELTA} point`);
    if (!op.rationale?.trim()) return refuse("a re-score needs a rationale");
    if (!op.evidenceIds?.length) return refuse("a re-score needs evidenceIds");
    // At least one finding of any answer sent to this run must back the move, not necessarily the newest. Answers already weighed are not sent, so they do not count.
    if (!op.evidenceIds.some((id) => entry.sentFindingIds.has(id)))
      return refuse("evidenceIds must include a finding added by an answer sent to this re-score");
    entry.applying = true;
    return { ok: true };
  }

  /** The run's patch became version `toVersion`. */
  noteApplied(
    runId: string,
    applied: { fromVersion: number; toVersion: number; scoreBefore: number; scoreAfter: number },
  ) {
    const e = this.byRun.get(runId);
    if (!e) return;
    e.applied = applied;
    // Stored now, not when the run ends: after a restart the sweep must not offer a Retry that would move the score again.
    e.recorded = this.record(e, { status: "done", ...applied });
    this.applyEnded(e);
  }

  /** The run's patch would leave the score where it is (already at the end of the scale): the run ends unchanged at that score. */
  noteStayed(runId: string, score: number) {
    const e = this.byRun.get(runId);
    if (!e) return;
    e.stayed = { scoreBefore: score, scoreAfter: score };
    this.applyEnded(e);
  }

  /** The apply of an authorized patch failed (engine refusal, storage error): the run may be judged on what really happened. */
  clearApplying(runId: string) {
    const e = this.byRun.get(runId);
    if (!e || !e.applying) return;
    this.applyEnded(e);
  }

  /** The apply is over: what waited for it (the run's terminal event, or else the timer) decides now. */
  private applyEnded(e: Entry) {
    e.applying = false;
    if (e.ended) this.settle(e, e.ended);
    else if (e.timedOut) this.onTimeout(e);
  }

  /** The API refused a patch of this run for another reason than the allow-list (ownership, grounding, engine): remembered for the outcome. */
  noteRefused(runId: string, reason: string) {
    const e = this.byRun.get(runId);
    if (e) e.refused = reason;
  }

  /** The question of a run in flight was answered again; the run will leave that answer to a Retry only if it added a finding. */
  noteNewerAnswer(runId: string, addedFinding: boolean) {
    const e = this.byRun.get(runId);
    if (e) e.newerAnswerFound = addedFinding;
  }

  /** Relay listener: the run's terminal event decides the outcome. */
  onEvents = (events: readonly RunEvent[]): void => {
    for (const ev of events) {
      const e = this.byRun.get(ev.runId);
      if (!e) continue;
      if (ev.type !== "run.done" && ev.type !== "run.error") continue;
      if (e.applying) e.ended = ev; // the score may be moving right now: the apply decides (applyEnded)
      else this.settle(e, ev);
    }
  };

  private settle(e: Entry, ev: TerminalEvent) {
    const judged = judgedPatch(e);
    if (judged) this.finish(e, judged);
    else if (e.refused) this.finish(e, rejected(e.refused));
    else if (ev.type === "run.done") this.finish(e, { status: "unchanged" });
    else this.finish(e, errorOutcome(ev));
  }

  private onTimeout(e: Entry) {
    if (!this.byRun.has(e.runId)) return;
    if (e.applying) {
      e.timedOut = true; // the apply decides (applyEnded)
      return;
    }
    this.finish(e, judgedPatch(e) ?? { status: "failed", failReason: "timeout" }, { cancel: true });
  }

  /** The allow-list refused the run's patch. */
  private fail(e: Entry, detail: string, cancel: boolean) {
    this.finish(e, rejected(detail), { cancel });
  }

  /** Records the outcome once, frees the dimension and (optionally) stops or closes the Python run. */
  private finish(
    e: Entry,
    outcome: Outcome,
    opts: { cancel?: boolean; attempts?: number; closeRun?: { code: RunErrorCode; message: string } } = {},
  ) {
    if (!this.byRun.delete(e.runId)) return;
    this.busy.delete(`${e.ideaId}:${e.dimension}`);
    this.clearTimer(e.timer);
    if (!this.record(e, outcome, opts.attempts) && !e.recorded) this.releaseNewerAnswer(e);
    if (opts.cancel) {
      void this.deps.client.cancel(e.runId).then((ok) => {
        if (!ok) this.deps.failRun?.(e.runId, "cancelled", "re-score ended by the API");
      });
    }
    if (opts.closeRun) this.deps.failRun?.(e.runId, opts.closeRun.code, opts.closeRun.message);
  }

  /** Stores the outcome on the questions the run weighed. False when its own question was answered again since the start (nothing is stored on it). */
  private record(e: Entry, outcome: Outcome, attempts?: number): boolean {
    const prev = this.deps.qa.getQuestion(e.ideaId, e.questionId)?.rescore;
    const rescore: Rescore = {
      status: outcome.status,
      dimensionKey: e.dimension,
      runId: e.runId,
      attempts: attempts ?? prev?.attempts ?? 1,
    };
    for (const k of ["failReason", "note", "fromVersion", "toVersion", "scoreBefore", "scoreAfter"] as const)
      if (outcome[k] !== undefined) Object.assign(rescore, { [k]: outcome[k] });
    const own = this.deps.qa.attempts(e.ideaId, e.questionId) === e.attempt;
    if (own) this.deps.qa.setRescore(e.ideaId, e.questionId, rescore);
    if (outcome.status === "done" || outcome.status === "unchanged") {
      // The other answers the run weighed are marked with the same outcome (no attempt counted) so they are not sent again.
      // One answered again since the start keeps its own state: this run never saw the newer answer.
      for (const { questionId: id, attempt } of e.others) {
        if (this.deps.qa.attempts(e.ideaId, id) !== attempt) continue;
        const other = this.deps.qa.getQuestion(e.ideaId, id)?.rescore;
        if (other?.status === "done" || other?.status === "unchanged") continue;
        this.deps.qa.setRescore(e.ideaId, id, { ...rescore, attempts: other?.attempts ?? 0 });
      }
    }
    return own;
  }

  /**
   * The run's own question was answered again while it ran, and that answer was left showing `running` (app.ts). The outcome belongs to the
   * older answer, so the newer one gets the state it would have had on a busy dimension (Retry available, no attempt counted), or none
   * when it added no finding (rejected, or nothing new to weigh): Retry would be refused.
   */
  private releaseNewerAnswer(e: Entry) {
    if (e.newerAnswerFound)
      this.store(e.ideaId, e.questionId, { status: "failed", dimensionKey: e.dimension, attempts: 0, failReason: "busy" });
    else this.deps.qa.clearRescore(e.ideaId, e.questionId);
  }

  private store(ideaId: string, questionId: string, rescore: Rescore): Rescore {
    this.deps.qa.setRescore(ideaId, questionId, rescore);
    return rescore;
  }
}

/** The outcome the run's patch already settled, however the run itself ends; undefined when no patch got through. */
function judgedPatch(e: Entry): Outcome | undefined {
  if (e.applied) return { status: "done", ...e.applied };
  if (e.stayed) return { status: "unchanged", ...e.stayed };
  return undefined;
}

const clip = (s: string) => s.slice(0, NOTE_MAX);

/** A refusal by the report rules: `note` holds what was refused. */
const rejected = (detail: string): Outcome => ({ status: "failed", failReason: "rejected", ...(detail ? { note: clip(detail) } : {}) });

/** The outcome of a run that ended in `run.error` (Python's code decides: its own 100 s deadline arrives before the API's 120 s timer). */
function errorOutcome({ code, message, reason }: Extract<TerminalEvent, { type: "run.error" }>): Outcome {
  if (reason) return { status: "failed", failReason: reason };
  // Python ends a patch the API refused for a reason the allow-list did not record (a conflict, say) with "rejected: <reason>".
  if (code === "validation" && message.startsWith("rejected:")) return rejected(message.slice("rejected:".length).trim());
  // Python publishes a run that was cancelled (by the founder or at shutdown) as internal / "cancelled".
  if (code === "internal" && message === "cancelled") return { status: "failed", failReason: "cancelled" };
  // Every other code is its own reason: budget, validation, internal, cancelled, provider, timeout.
  return { status: "failed", failReason: code };
}
