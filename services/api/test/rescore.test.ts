import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import Database from "better-sqlite3";
import { schemas, type AnswerVerdict, type EvaluateAnswerRequest, type EvaluateAnswerResponse, type Question, type Report, type RescoreRequest, type RunEvent } from "@mye/contracts";
import { createApp } from "../src/app.js";
import { LOCAL_USER_ID } from "../src/auth.js";
import type { AnswerEvaluator } from "../src/answers.js";
import { MIGRATIONS, migrate } from "../src/db/migrations.js";
import { defaultEngine, EngineError } from "../src/engine.js";
import { InMemoryQaRepo } from "../src/qa-repo.js";
import { InMemoryRepo } from "../src/repo.js";
import { SqliteRepo } from "../src/repo-sqlite.js";
import { createServer } from "../src/server.js";
import { RescoreClientError, RescoreService, type RescoreClient } from "../src/rescore.js";
import { seedReport } from "./fixtures.js";
import { H, personaPatches, skeleton, type Scored } from "./scoring-fixtures.js";

const TOKEN = "fake-token-0000000000000000000000000000";
const TS = "2026-12-22T00:00:00.000Z";
const IDEA = "cargobike";
const RUBRIC: [string, string, string, string] = ["Names a buyer", "Gives a number", "States a source", "Names a next step"];
const verdictOf = (verdict: AnswerVerdict["verdict"], questionId: string): AnswerVerdict => ({
  questionId,
  verdict,
  summary: "Looks fine.",
  checks: RUBRIC.map((check) => ({ check, passed: verdict !== "rejected", note: "ok" })) as AnswerVerdict["checks"],
});
const done = (runId: string): RunEvent => ({ runId, seq: 9, ts: TS, type: "run.done", tokensIn: 1, tokensOut: 1, costUsd: 0 });
const errored = (runId: string): RunEvent => ({ runId, seq: 9, ts: TS, type: "run.error", code: "provider", message: "boom" });

class StubClient implements RescoreClient {
  started: RescoreRequest[] = [];
  cancelled: string[] = [];
  failWith: RescoreClientError | undefined;
  cancelOk = true;
  async start(req: RescoreRequest) {
    if (this.failWith) throw this.failWith;
    this.started.push(req);
  }
  async cancel(runId: string) {
    this.cancelled.push(runId);
    return this.cancelOk;
  }
}

/** Evaluator whose verdict and ops each test sets. */
class Evaluator implements AnswerEvaluator {
  verdict: AnswerVerdict["verdict"] = "accepted";
  withFinding = true;
  badOp = false;
  async evaluate(r: EvaluateAnswerRequest): Promise<EvaluateAnswerResponse> {
    const ops: unknown[] = [];
    if (this.withFinding) ops.push({ op: "addFinding", finding: { id: "x", persona: r.question.by, text: "Founder reports nine of twelve shops would pay.", grounding: { kind: "estimate", method: "Founder's own count of interviews" } } });
    if (this.badOp) ops.push({ op: "setThesis", thesis: "a different thesis" });
    return { verdict: verdictOf(this.verdict, r.question.id), ...(ops.length ? { patch: { ideaId: r.ideaId, baseVersion: 1, author: { kind: "persona", id: r.question.by }, reason: "answer", ops } } : {}) } as EvaluateAnswerResponse;
  }
}

let repo: InMemoryRepo;
let qa: InMemoryQaRepo;
let client: StubClient;
let evaluator: Evaluator;
let svc: RescoreService;
let app: ReturnType<typeof createApp>;
let timers: { fn: () => void; ms: number; cleared: boolean }[];
let failed: string[];
let hex = 0;
const call = (path: string, init: RequestInit = {}) => app.request(`/v1${path}`, { headers: H, ...init });
const post = (path: string, body?: unknown) => call(path, { method: "POST", ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
const json = async <T>(r: Response) => (await r.json()) as T;
const answer = (questionId: string) => post(`/ideas/${IDEA}/answers`, { questionId, answer: "Nine of twelve shops said they would pay." });
const getQ = (id: string) => qa.getQuestion(IDEA, id)!;
const latest = async () => (await repo.getVersion(IDEA, (await repo.getIdea("u1", IDEA))!.currentVersion))!;

const mkService = (extra: Partial<ConstructorParameters<typeof RescoreService>[0]> = {}) =>
  new RescoreService({
    qa,
    runs: { putRun: () => undefined },
    client,
    now: () => new Date(TS),
    newHex: () => (++hex).toString(16).padStart(12, "0"),
    setTimer: (fn, ms) => timers.push({ fn, ms, cleared: false }) - 1,
    clearTimer: (h) => void (timers[h as number]!.cleared = true),
    failRun: (id) => void failed.push(id),
    ...extra,
  });
const mkApp = () => createApp({ repo, engine: defaultEngine(), qa, answers: evaluator, rescore: svc, internalToken: TOKEN, newId: () => IDEA, now: () => new Date(TS) });

const SCORED: Record<string, Scored> = Object.fromEntries(["market", "problem", "customer", "competition", "regulatory", "feasibility", "gtm", "economics", "founder"].map((k) => [k, { score: 6, evidence: "cited" as const }]));
/** Posts the skeleton report and has every persona score every dimension (version 10, scoring model 2). */
async function seedScored() {
  expect((await post("/ideas", { raw: "Cargo bike rental for small city shops", id: IDEA })).status).toBe(201);
  expect((await post(`/reports/${IDEA}/versions`, skeleton(IDEA))).status).toBe(201);
  for (const p of personaPatches(IDEA, SCORED)) {
    const v = (await repo.getIdea("u1", IDEA))!.currentVersion;
    expect((await post(`/reports/${IDEA}/patches`, { ...p, baseVersion: v })).status).toBe(201);
  }
}
type QOver = { by?: Question["by"]; dimension?: string; dimensionKey?: string | undefined };
const ask = (id: string, over: QOver = {}) =>
  qa.addQuestions(IDEA, [{ by: "redteam", dimension: "Market size", dimensionKey: "market", question: `Question ${id}?`, why: "Needed", rubric: RUBRIC, ...over } as never], TS, () => id)[0]!;

beforeEach(async () => {
  hex = 0;
  timers = [];
  failed = [];
  repo = new InMemoryRepo();
  qa = new InMemoryQaRepo();
  client = new StubClient();
  evaluator = new Evaluator();
  svc = mkService();
  app = mkApp();
  await seedScored();
});

/** Answers an accepted question on the market dimension (owner: market) and returns the reply. */
async function answered(id = "q-1", over: QOver = {}) {
  ask(id, over);
  const res = await answer(id);
  expect(res.status).toBe(200);
  return json<{ verdict: AnswerVerdict; question: Question; rescore?: Question["rescore"]; patchError?: string }>(res);
}
/** The adjustScore patch the market persona would send, for the answer finding stored by question `qid`. */
async function rescorePatch(runId: string, over: Record<string, unknown> = {}) {
  const v = await latest();
  const fid = v.report.findings.find((f) => f.answer?.questionId === "q-1")?.id ?? "none";
  return post(`/reports/${IDEA}/patches`, {
    ideaId: IDEA,
    baseVersion: v.report.version,
    author: { kind: "persona", id: "market", runId },
    reason: "founder answer",
    ops: [{ op: "adjustScore", dimension: "market", delta: 1, rationale: "The answer meets the next band criteria.", evidenceIds: [fid] }],
    ...over,
  });
}

describe("trigger", () => {
  it("starts a run for an accepted answer, owned by the dimension's owner, and replies running", async () => {
    const r = await answered();
    expect(r.rescore).toEqual({ status: "running", dimensionKey: "market", runId: "rescore-000000000001", attempts: 1 });
    expect(r.question.rescore).toEqual(r.rescore);
    expect(client.started).toHaveLength(1);
    const req = client.started[0]!;
    // persona is the owner of "market" (market), not the asking persona (redteam, which owns no dimension)
    expect(req).toMatchObject({ ideaId: IDEA, runId: "rescore-000000000001", persona: "market", dimensionKey: "market" });
    expect(req.answers).toHaveLength(1);
    expect(req.answers[0]).toMatchObject({ questionId: "q-1", answer: "Nine of twelve shops said they would pay.", verdict: "accepted" });
    expect(req.answers[0]!.findingIds).toHaveLength(1);
    expect(timers).toHaveLength(1);
    expect(timers[0]!.ms).toBe(120_000);
    expect(getQ("q-1").rescore?.status).toBe("running");
  });

  it("records the run (kind rescore) in the run store", async () => {
    const puts: unknown[] = [];
    svc = mkService({ runs: { putRun: (r) => void puts.push(r) } });
    app = mkApp();
    await answered();
    expect(puts[0]).toMatchObject({ id: "rescore-000000000001", ideaId: IDEA, userId: "u1", state: "queued", status: { kind: "rescore", dimensionKey: "market" } });
  });

  it("the generated run id and the whole request follow the RescoreRequest contract", async () => {
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    addFormats.default(ajv);
    for (const s of Object.values(schemas)) ajv.addSchema(s as object);
    const check = ajv.getSchema("https://myencubetore.dev/schemas/qa.schema.json#/$defs/RescoreRequest")!;
    svc = new RescoreService({ qa, runs: { putRun: () => undefined }, client }); // no newHex: the real generator
    app = mkApp();
    await answered();
    expect(check(client.started[0]), JSON.stringify(check.errors)).toBe(true);
    expect(check({ ...client.started[0], runId: "run-1" })).toBe(false);
  });

  it("a partial answer also triggers", async () => {
    evaluator.verdict = "partial";
    expect((await answered()).rescore?.status).toBe("running");
  });

  it("a rejected verdict carries no rescore and starts nothing", async () => {
    evaluator.verdict = "rejected";
    const r = await answered();
    expect(r.rescore).toBeUndefined();
    expect(getQ("q-1").rescore).toBeUndefined();
    expect(client.started).toHaveLength(0);
  });

  it("an evaluator patch that failed to apply carries no rescore", async () => {
    evaluator.badOp = true;
    const r = await answered();
    expect(r.patchError).toBeDefined();
    expect(r.rescore).toBeUndefined();
    expect(client.started).toHaveLength(0);
  });

  it("the asker need not own the dimension: its finding lands on the question's dimension", async () => {
    const r = await answered();
    expect(r.patchError).toBeUndefined();
    const f = (await latest()).report.findings.find((x) => x.answer?.questionId === "q-1")!;
    expect(f).toMatchObject({ persona: "redteam", dimension: "market", founderInput: true });
  });

  it("skips a legacy report with note legacy-report", async () => {
    repo = new InMemoryRepo();
    const legacy = { ...skeleton(IDEA), dimensions: skeleton(IDEA).dimensions.map((d) => ({ ...d })) };
    await repo.createIdea({ id: IDEA, userId: "u1", raw: "Cargo bike rental for small city shops", stage: "dd", currentVersion: 0, createdAt: TS });
    await seedReport(repo, "u1", legacy);
    app = mkApp();
    const r = await answered();
    expect(r.rescore).toEqual({ status: "skipped", dimensionKey: "market", attempts: 0, skipReason: "legacy-report" });
    expect(client.started).toHaveLength(0);
  });

  it("skips a manual score with note manual-score", async () => {
    repo = new InMemoryRepo();
    const rep = skeleton(IDEA);
    rep.scoringModel = 2;
    rep.dimensions = rep.dimensions.map((d) => (d.key === "market" ? { ...d, manual: true, assessed: true } : d));
    await repo.createIdea({ id: IDEA, userId: "u1", raw: "Cargo bike rental for small city shops", stage: "dd", currentVersion: 0, createdAt: TS });
    await seedReport(repo, "u1", rep);
    app = mkApp();
    const r = await answered();
    expect(r.rescore).toEqual({ status: "skipped", dimensionKey: "market", attempts: 0, skipReason: "manual-score" });
    expect(client.started).toHaveLength(0);
  });

  it("stores no rescore and starts nothing when no dimension resolves (asker owns two dimensions, none given)", async () => {
    const r = await answered("q-1", { by: "customer", dimensionKey: undefined });
    expect(r.rescore).toBeUndefined();
    expect(getQ("q-1").rescore).toBeUndefined();
    expect(client.started).toHaveLength(0);
    expect(svc.inFlight).toBe(0);
  });

  it("an accepted answer that added no finding is unchanged with no run and no Python call", async () => {
    evaluator.withFinding = false;
    const r = await answered();
    expect(r.rescore).toEqual({ status: "unchanged", dimensionKey: "market", attempts: 0 });
    expect(client.started).toHaveLength(0);
    expect(svc.inFlight).toBe(0);
    expect(timers).toHaveLength(0);
  });

  it("a question whose asker owns another dimension cannot inform this one: no finding, no re-score", async () => {
    const before = (await latest()).report;
    const r = await answered("q-1", { by: "compliance", dimensionKey: "market" });
    expect(r.patchError).toContain("dimension market is owned by market, not compliance");
    expect(r.rescore).toBeUndefined();
    expect(client.started).toHaveLength(0);
    expect((await latest()).report).toEqual(before);
  });

  it("an old question without a key falls back to the asker's single dimension", async () => {
    const r = await answered("q-1", { by: "compliance", dimensionKey: undefined });
    expect(r.rescore).toMatchObject({ status: "running", dimensionKey: "regulatory" });
    expect(client.started[0]!.persona).toBe("compliance");
  });

  it("a busy dimension gets failed/busy and starts nothing; other dimensions are free", async () => {
    await answered("q-1");
    ask("q-2");
    const second = await json<{ rescore: Question["rescore"] }>(await answer("q-2"));
    expect(second.rescore).toEqual({ status: "failed", dimensionKey: "market", attempts: 0, failReason: "busy" });
    expect(client.started).toHaveLength(1);
    ask("q-3", { dimensionKey: "competition", dimension: "Competition" });
    expect((await json<{ rescore: { status: string } }>(await answer("q-3"))).rescore.status).toBe("running");
    expect(client.started[1]).toMatchObject({ dimensionKey: "competition", persona: "intel" });
  });

  it("Python 429 stores failed/busy; the answer still stands", async () => {
    client.failWith = new RescoreClientError("limit", 429);
    const r = await answered();
    expect(r.rescore).toMatchObject({ status: "failed", failReason: "busy", attempts: 0 });
    expect(r.question.status).toBe("accepted");
    expect(getQ("q-1").answer?.verdict).toBeDefined();
    expect(failed).toEqual(["rescore-000000000001"]);
    expect(svc.inFlight).toBe(0);
  });

  it("any other Python error stores failed/provider and frees the dimension", async () => {
    client.failWith = new RescoreClientError("nope", 404);
    expect((await answered()).rescore).toMatchObject({ status: "failed", failReason: "provider" });
    client.failWith = new RescoreClientError("unreachable");
    ask("q-2");
    expect((await json<{ rescore: { failReason: string } }>(await answer("q-2"))).rescore.failReason).toBe("provider");
    client.failWith = undefined;
    ask("q-3");
    expect((await json<{ rescore: { status: string } }>(await answer("q-3"))).rescore.status).toBe("running");
  });

  it("validates the reply against AnswerResponse", async () => {
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    addFormats.default(ajv);
    for (const s of Object.values(schemas)) ajv.addSchema(s as object);
    const check = ajv.getSchema("https://myencubetore.dev/schemas/qa.schema.json#/$defs/AnswerResponse")!;
    const r = await answered();
    expect(check(r), JSON.stringify(check.errors)).toBe(true);
    ask("q-2", { by: "customer", dimensionKey: undefined });
    const skipped = await json(await answer("q-2"));
    expect(check(skipped), JSON.stringify(check.errors)).toBe(true);
  });
});

describe("patch allow-list for a rescore run", () => {
  const RUN = "rescore-000000000001";
  beforeEach(async () => {
    await answered();
  });
  const bad = async (over: Record<string, unknown>) => {
    const res = await rescorePatch(RUN, over);
    expect([res.status, (await json<{ code: string }>(res)).code]).toEqual([403, "forbidden"]);
    expect(getQ("q-1").rescore).toMatchObject({ status: "failed" });
    expect(getQ("q-1").rescore).toMatchObject({ failReason: "rejected", note: expect.stringMatching(/\S/) });
    expect(client.cancelled).toEqual([RUN]);
    expect((await latest()).report.version).toBe(10); // nothing written
  };
  const op = { op: "adjustScore", dimension: "market", delta: 1, rationale: "The answer meets the next band criteria.", evidenceIds: ["f-market-market"] };

  it("accepts exactly one adjustScore on the dimension by the owner with an answer finding", async () => {
    const res = await rescorePatch(RUN);
    expect(res.status).toBe(201);
    expect((await latest()).report.version).toBe(11);
  });
  it("refuses another op", async () => {
    await bad({ ops: [{ op: "setScore", dimension: "market", score: 7, rationale: "Meets the band criteria", evidenceIds: ["f-market-market"] }] });
  });
  it("refuses two ops", async () => {
    await bad({ ops: [op, op] });
  });
  it("refuses another dimension", async () => {
    await bad({ ops: [{ ...op, dimension: "competition" }] });
  });
  it("refuses another persona", async () => {
    await bad({ author: { kind: "persona", id: "intel", runId: RUN } });
  });
  it("refuses evidence that holds no answer finding", async () => {
    await bad({ ops: [{ ...op, evidenceIds: ["f-market-market"] }] });
  });
  it("refuses a missing rationale", async () => {
    const v = await latest();
    const fid = v.report.findings.find((f) => f.answer)!.id;
    await bad({ ops: [{ op: "adjustScore", dimension: "market", delta: 1, evidenceIds: [fid] }] });
  });
  it("refuses an unknown rescore run id with 403 forbidden", async () => {
    const res = await rescorePatch("rescore-ffffffffffff");
    expect([res.status, (await json<{ code: string }>(res)).code]).toEqual([403, "forbidden"]);
    expect(getQ("q-1").rescore?.status).toBe("running"); // the real run is untouched
  });
  it("an ownership refusal uses the code forbidden", async () => {
    const res = await post(`/reports/${IDEA}/patches`, { ideaId: IDEA, baseVersion: 10, author: { kind: "persona", id: "intel", runId: "run-1" }, reason: "test", ops: [{ op: "adjustScore", dimension: "market", delta: 1, rationale: "Meets the criteria", evidenceIds: ["f-market-market"] }] });
    expect([res.status, (await json<{ code: string }>(res)).code]).toEqual([403, "forbidden"]);
  });
});

describe("completion", () => {
  const RUN = "rescore-000000000001";
  beforeEach(async () => {
    await answered();
  });

  it("run.done after a version: done with versions and scores", async () => {
    expect((await rescorePatch(RUN)).status).toBe(201);
    svc.onEvents([done(RUN)]);
    expect(getQ("q-1").rescore).toEqual({ status: "done", dimensionKey: "market", runId: RUN, attempts: 1, fromVersion: 10, toVersion: 11, scoreBefore: 6, scoreAfter: 7 });
    expect(timers[0]!.cleared).toBe(true);
    expect(svc.inFlight).toBe(0);
    expect((await latest()).report.dimensions.find((d) => d.key === "market")!.score).toBe(7);
  });

  it("run.done without a version: unchanged", async () => {
    svc.onEvents([done(RUN)]);
    expect(getQ("q-1").rescore).toEqual({ status: "unchanged", dimensionKey: "market", runId: RUN, attempts: 1 });
  });

  it("run.error: failed/provider; the answer, verdict and findings stay", async () => {
    svc.onEvents([errored(RUN)]);
    expect(getQ("q-1").rescore).toEqual({ status: "failed", dimensionKey: "market", runId: RUN, attempts: 1, failReason: "provider" });
    expect(getQ("q-1").status).toBe("accepted");
    expect((await latest()).report.findings.some((f) => f.answer?.questionId === "q-1")).toBe(true);
  });

  it("run.error with code timeout (Python's 100 s deadline): failed/timeout", () => {
    const err = (code: string, message: string): RunEvent => ({ runId: RUN, seq: 9, ts: TS, type: "run.error", code, message }) as RunEvent;
    svc.onEvents([err("timeout", "timeout after 100s")]);
    expect(getQ("q-1").rescore).toMatchObject({ status: "failed", failReason: "timeout" });
  });

  it("run.error validation with a rejected: message keeps the reason", () => {
    svc.onEvents([{ runId: RUN, seq: 9, ts: TS, type: "run.error", code: "validation", message: "rejected: stale base version" } as RunEvent]);
    expect(getQ("q-1").rescore).toMatchObject({ status: "failed", failReason: "rejected", note: "stale base version" });
  });

  it("run.done after a refused (non allow-list) patch: failed/rejected with the reason, max 200 chars", async () => {
    // owner market, but the evidence id does not exist: refused by grounding, not by the allow-list
    const v = await latest();
    const fid = v.report.findings.find((f) => f.answer)!.id;
    const res = await rescorePatch(RUN, { ops: [{ op: "adjustScore", dimension: "market", delta: 1, rationale: "x".repeat(10), evidenceIds: [fid, "f-missing"] }] });
    expect(res.status).toBe(422);
    svc.onEvents([done(RUN)]);
    const r = getQ("q-1").rescore!;
    expect(r.status).toBe("failed");
    expect(r.failReason).toBe("rejected");
    expect(r.note).toMatch(/\S/);
    expect(r.note!.length).toBeLessThanOrEqual(200);
  });

  it("timeout: cancels the run and stores failed/timeout", async () => {
    timers[0]!.fn();
    expect(getQ("q-1").rescore).toEqual({ status: "failed", dimensionKey: "market", runId: RUN, attempts: 1, failReason: "timeout" });
    expect(client.cancelled).toEqual([RUN]);
    await Promise.resolve();
    expect(failed).toEqual([]); // cancel acknowledged: no synthetic event
    expect(svc.inFlight).toBe(0);
    // a late run.done changes nothing
    svc.onEvents([done(RUN)]);
    expect(getQ("q-1").rescore?.status).toBe("failed");
  });

  it("timeout when Python cannot cancel closes the run with a synthetic error", async () => {
    client.cancelOk = false;
    timers[0]!.fn();
    await new Promise((r) => setTimeout(r, 0));
    expect(failed).toEqual([RUN]);
  });

  it("frees the dimension after the end so a later answer can re-score", async () => {
    svc.onEvents([done(RUN)]);
    ask("q-2");
    expect((await json<{ rescore: { status: string; attempts: number } }>(await answer("q-2"))).rescore).toMatchObject({ status: "running", attempts: 1 });
    // q-1 was weighed (unchanged): it is not sent again
    expect(client.started[1]!.answers.map((a) => a.questionId)).toEqual(["q-2"]);
  });
});

describe("POST /ideas/:id/questions/:qid/rescore", () => {
  const retry = (id: string) => post(`/ideas/${IDEA}/questions/${id}/rescore`);

  it("202 with a new run after a failure, counting the attempt; reads the latest report", async () => {
    await answered();
    svc.onEvents([errored("rescore-000000000001")]);
    const res = await retry("q-1");
    expect(res.status).toBe(202);
    expect(await json(res)).toEqual({ rescore: { status: "running", dimensionKey: "market", runId: "rescore-000000000002", attempts: 2 } });
    expect(client.started).toHaveLength(2);
    expect(client.started[1]!.answers[0]!.findingIds).toHaveLength(1);
  });

  it("409 while one is running", async () => {
    await answered();
    expect((await retry("q-1")).status).toBe(409);
  });

  it("409 at 3 attempts", async () => {
    await answered();
    for (let i = 1; i < 3; i++) {
      svc.onEvents([errored(`rescore-00000000000${i}`)]);
      expect((await retry("q-1")).status).toBe(202);
    }
    svc.onEvents([errored("rescore-000000000003")]);
    expect(getQ("q-1").rescore?.attempts).toBe(3);
    expect((await retry("q-1")).status).toBe(409);
  });

  it("409 when the answer added no finding, and when the question has no dimension", async () => {
    evaluator.withFinding = false;
    await answered();
    expect((await retry("q-1")).status).toBe(409);
    evaluator.withFinding = true;
    await answered("q-2", { by: "customer", dimensionKey: undefined });
    expect((await retry("q-2")).status).toBe(409);
    expect(client.started).toHaveLength(0);
  });

  it("409 when the question is not accepted or partial; 404 for an unknown question", async () => {
    evaluator.verdict = "rejected";
    await answered();
    expect((await retry("q-1")).status).toBe(409);
    ask("q-open");
    expect((await retry("q-open")).status).toBe(409);
    expect((await retry("q-none")).status).toBe(404);
  });

  it("422 when the report is legacy", async () => {
    repo = new InMemoryRepo();
    await repo.createIdea({ id: IDEA, userId: "u1", raw: "Cargo bike rental for small city shops", stage: "dd", currentVersion: 0, createdAt: TS });
    await seedReport(repo, "u1", skeleton(IDEA));
    app = mkApp();
    await answered();
    expect((await retry("q-1")).status).toBe(422);
  });

  it("202 with skipped when the dimension turned manual", async () => {
    await answered();
    svc.onEvents([errored("rescore-000000000001")]);
    const v = await latest();
    const report: Report = { ...v.report, version: 11, dimensions: v.report.dimensions.map((d) => (d.key === "market" ? { ...d, manual: true } : d)) };
    await repo.appendVersion("u1", IDEA, { report, summary: { ...v.summary, version: 11 } });
    const res = await retry("q-1");
    expect(res.status).toBe(202);
    expect((await json<{ rescore: { status: string; note: string } }>(res)).rescore).toMatchObject({ status: "skipped", skipReason: "manual-score" });
  });

  it("501 without the service", async () => {
    const bare = createApp({ repo, engine: defaultEngine(), qa, answers: evaluator, internalToken: TOKEN, newId: () => IDEA });
    expect((await bare.request(`/v1/ideas/${IDEA}/questions/q-1/rescore`, { method: "POST", headers: H })).status).toBe(501);
  });
});

describe("restart sweep and storage", () => {
  it("marks running questions failed/interrupted and leaves the rest", () => {
    const sqlite = new SqliteRepo(":memory:");
    try {
      sqlite.qa.addQuestions(IDEA, [{ by: "market", dimension: "Market size", dimensionKey: "market", question: "A?", why: "w", rubric: RUBRIC }, { by: "market", dimension: "Market size", dimensionKey: "market", question: "B?", why: "w", rubric: RUBRIC }], TS, (() => { let n = 0; return () => `q-${++n}`; })());
      expect(sqlite.qa.setRescore(IDEA, "q-1", { status: "running", dimensionKey: "market", runId: "rescore-1", attempts: 1 })).toBe(true);
      expect(sqlite.qa.setRescore(IDEA, "q-2", { status: "done", dimensionKey: "market", attempts: 1, fromVersion: 1, toVersion: 2, scoreBefore: 5, scoreAfter: 6 })).toBe(true);
      expect(sqlite.qa.setRescore(IDEA, "nope", { status: "running", dimensionKey: "market", attempts: 1 })).toBe(false);
      expect(new RescoreService({ qa: sqlite.qa, runs: sqlite, client: new StubClient() }).sweep()).toBe(1);
      expect(sqlite.qa.getQuestion(IDEA, "q-1")?.rescore).toEqual({ status: "failed", dimensionKey: "market", runId: "rescore-1", attempts: 1, failReason: "interrupted" });
      expect(sqlite.qa.getQuestion(IDEA, "q-2")?.rescore?.status).toBe("done");
      expect(sqlite.qa.listQuestions(IDEA)[0]!.rescore?.failReason).toBe("interrupted");
    } finally {
      sqlite.close();
    }
  });

  it("createServer sweeps at start", () => {
    const sqlite = new SqliteRepo(":memory:");
    try {
      sqlite.qa.addQuestions(IDEA, [{ by: "market", dimension: "Market size", dimensionKey: "market", question: "A?", why: "w", rubric: RUBRIC }], TS, () => "q-1");
      sqlite.qa.setRescore(IDEA, "q-1", { status: "running", dimensionKey: "market", attempts: 1 });
      const { relay } = createServer({ repo: sqlite, engine: defaultEngine(), internalToken: TOKEN, rescoreClient: new StubClient() });
      relay.close();
      expect(sqlite.qa.getQuestion(IDEA, "q-1")?.rescore).toMatchObject({ status: "failed", failReason: "interrupted" });
    } finally {
      sqlite.close();
    }
  });

  it("migration 9 upgrades a database created before it, keeps its questions, and is idempotent", () => {
    const db = new Database(":memory:");
    migrate(db, MIGRATIONS.slice(0, 8));
    db.prepare("INSERT INTO questions (id, idea_id, by_persona, dimension, question, question_key, why, rubric_json, status, created_at) VALUES ('q-old','i-1','market','Market','Q?','k','w',?, 'open', ?)").run(JSON.stringify(RUBRIC), TS);
    migrate(db);
    expect(MIGRATIONS).toHaveLength(9);
    const cols = (db.prepare("PRAGMA table_info(questions)").all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain("rescore_json");
    expect(db.prepare("SELECT rescore_json FROM questions WHERE id = 'q-old'").get()).toEqual({ rescore_json: null });
    migrate(db); // again: no-op
    // a database that already has the column but not the schema_migrations row
    const db2 = new Database(":memory:");
    migrate(db2, MIGRATIONS.slice(0, 8));
    db2.exec("ALTER TABLE questions ADD COLUMN rescore_json TEXT");
    expect(() => migrate(db2)).not.toThrow();
    db.close();
    db2.close();
  });
});

describe("retry only after a failure", () => {
  const retry = (id: string) => post(`/ideas/${IDEA}/questions/${id}/rescore`);
  const msg = async (r: Response) => (await json<{ error: string }>(r)).error;

  it("409 after done, unchanged and skipped, each with its reason; nothing is started", async () => {
    await answered();
    expect((await rescorePatch("rescore-000000000001")).status).toBe(201);
    svc.onEvents([done("rescore-000000000001")]);
    const afterDone = await retry("q-1");
    expect([afterDone.status, await msg(afterDone)]).toEqual([409, expect.stringContaining("already re-checked")]);

    ask("q-2", { dimensionKey: "competition", dimension: "Competition" });
    await answer("q-2");
    svc.onEvents([done("rescore-000000000002")]);
    const afterUnchanged = await retry("q-2");
    expect([afterUnchanged.status, await msg(afterUnchanged)]).toEqual([409, expect.stringContaining("nothing new to weigh")]);

    qa.setRescore(IDEA, "q-2", { status: "skipped", dimensionKey: "competition", attempts: 0, skipReason: "manual-score" });
    const afterSkipped = await retry("q-2");
    expect([afterSkipped.status, await msg(afterSkipped)]).toEqual([409, expect.stringContaining("not applicable")]);
    expect(client.started).toHaveLength(2);
  });
});

describe("an answer justifies at most one move", () => {
  const adjust = async (runId: string, evidenceIds: string[]) => {
    const v = await latest();
    return post(`/reports/${IDEA}/patches`, {
      ideaId: IDEA,
      baseVersion: v.report.version,
      author: { kind: "persona", id: "market", runId },
      reason: "founder answer",
      ops: [{ op: "adjustScore", dimension: "market", delta: 1, rationale: "The answer meets the next band criteria.", evidenceIds }],
    });
  };
  const fids = async (qid: string) => (await latest()).report.findings.filter((f) => f.answer?.questionId === qid).map((f) => f.id);

  it("a second answer after a partial rests on its own finding, not the first answer's", async () => {
    evaluator.verdict = "partial";
    await answered();
    svc.onEvents([errored("rescore-000000000001")]);
    evaluator.verdict = "accepted";
    const res = await answer("q-1");
    expect(res.status).toBe(200);
    expect((await json<{ rescore: { status: string } }>(res)).rescore.status).toBe("running");
    const [first, second] = await fids("q-1");
    expect(first).toMatch(/-1-0$/);
    expect(second).toMatch(/-2-0$/);
    expect(client.started[1]!.answers[0]!.findingIds).toEqual([second]);
    const refused = await adjust("rescore-000000000002", [first!]);
    expect([refused.status, (await json<{ code: string }>(refused)).code]).toEqual([403, "forbidden"]);
    expect(getQ("q-1").rescore).toMatchObject({ failReason: "rejected", note: expect.stringMatching(/\S/) });
    // a new run (retry after the failure) with the new finding is accepted
    expect((await post(`/ideas/${IDEA}/questions/q-1/rescore`)).status).toBe(202);
    expect((await adjust("rescore-000000000003", [first!, second!])).status).toBe(201);
  });

  it("a second answer that added no finding starts no run even though the first one did", async () => {
    evaluator.verdict = "partial";
    await answered();
    svc.onEvents([errored("rescore-000000000001")]);
    evaluator.withFinding = false;
    evaluator.verdict = "accepted";
    const r = await json<{ rescore: Question["rescore"] }>(await answer("q-1"));
    expect(r.rescore).toMatchObject({ status: "unchanged", attempts: 0 });
    expect(client.started).toHaveLength(1);
  });

  it("an already weighed answer on the dimension is not sent again and cannot back a move alone", async () => {
    await answered("q-1");
    svc.onEvents([done("rescore-000000000001")]);
    ask("q-2");
    await answer("q-2");
    expect(client.started[1]!.answers.map((a) => a.questionId)).toEqual(["q-2"]);
    const [f1] = await fids("q-1");
    const refused = await adjust("rescore-000000000002", [f1!]);
    expect(refused.status).toBe(403);
  });

  it("a failed answer is sent again, also after a refused patch; a done run marks it weighed", async () => {
    await answered("q-1");
    svc.onEvents([errored("rescore-000000000001")]);
    ask("q-2");
    await answer("q-2");
    expect(client.started[1]!.answers.map((a) => a.questionId)).toEqual(["q-2", "q-1"]);
    const [f1] = await fids("q-1");
    const [f2] = await fids("q-2");
    // evidence from no sent answer: refused (this also fails the run), so use a fresh run via retry
    expect((await adjust("rescore-000000000002", ["f-market-market"])).status).toBe(403);
    expect((await post(`/ideas/${IDEA}/questions/q-2/rescore`)).status).toBe(202);
    expect(client.started[2]!.answers.map((a) => a.questionId)).toEqual(["q-2", "q-1"]);
    expect((await adjust("rescore-000000000003", [f1!, f2!])).status).toBe(201);
    svc.onEvents([done("rescore-000000000003")]);
    const q2 = getQ("q-2").rescore!;
    expect(q2).toMatchObject({ status: "done", runId: "rescore-000000000003", fromVersion: expect.any(Number), toVersion: expect.any(Number), scoreBefore: 6, scoreAfter: 7 });
    // q-1 carries the same terminal outcome without a counted attempt of its own
    expect(getQ("q-1").rescore).toEqual({ ...q2, attempts: 1 });
    // and is not sent again
    ask("q-3");
    await answer("q-3");
    expect(client.started[3]!.answers.map((a) => a.questionId)).toEqual(["q-3"]);
  });

  it("a finding of an earlier answer sent to the run backs the move alone", async () => {
    await answered("q-1");
    svc.onEvents([errored("rescore-000000000001")]);
    ask("q-2");
    await answer("q-2");
    const [f1] = await fids("q-1");
    // q-2 triggered the run; q-1's answer (its own run failed) went along with it
    expect(client.started[1]!.answers.map((a) => [a.questionId, a.findingIds])).toEqual([["q-2", await fids("q-2")], ["q-1", [f1]]]);
    const res = await adjust("rescore-000000000002", [f1!]);
    expect(res.status).toBe(201);
    svc.onEvents([done("rescore-000000000002")]);
    expect(getQ("q-2").rescore).toMatchObject({ status: "done", scoreBefore: 6, scoreAfter: 7 });
    expect(getQ("q-1").rescore).toMatchObject({ status: "done", runId: "rescore-000000000002" });
  });

  it("a run given several answers still refuses evidence from none of them", async () => {
    await answered("q-1");
    svc.onEvents([errored("rescore-000000000001")]);
    ask("q-2");
    await answer("q-2");
    expect(client.started[1]!.answers).toHaveLength(2);
    const before = (await latest()).report.version;
    expect((await adjust("rescore-000000000002", ["f-market-market"])).status).toBe(403);
    expect(getQ("q-2").rescore).toMatchObject({ status: "failed", failReason: "rejected", note: expect.stringMatching(/^evidenceIds must include/) });
    expect((await latest()).report.version).toBe(before);
  });

  it("an answer left out by the five-answer limit was not sent, so it cannot back the move alone", async () => {
    // five answers whose runs failed, then a sixth: the run gets the sixth and four of the five
    for (let i = 1; i <= 5; i++) {
      await answered(`q-${i}`);
      svc.onEvents([errored(client.started.at(-1)!.runId)]);
    }
    await answered("q-6");
    const run = client.started.at(-1)!;
    expect(run.answers).toHaveLength(5);
    const sent = new Set(run.answers.map((a) => a.questionId));
    const left = ["q-1", "q-2", "q-3", "q-4", "q-5"].filter((id) => !sent.has(id));
    expect(left).toHaveLength(1);
    expect((await adjust(run.runId, await fids(left[0]!))).status).toBe(403);
  });
});

describe("partial answers alone move a score by at most one point", () => {
  const move = async (runId: string, delta: number) => {
    const v = await latest();
    const evidenceIds = v.report.findings.filter((f) => f.answer).map((f) => f.id);
    return rescorePatch(runId, { ops: [{ op: "adjustScore", dimension: "market", delta, rationale: "The answer meets the next band criteria.", evidenceIds }] });
  };
  const marketScore = async () => (await latest()).report.dimensions.find((d) => d.key === "market")!.score;

  it.each([2, -2])("refuses a move of %i when the only answer is partial, and the run fails with the reason", async (delta) => {
    evaluator.verdict = "partial";
    await answered();
    const res = await move("rescore-000000000001", delta);
    expect([res.status, (await json<{ code: string }>(res)).code]).toEqual([403, "forbidden"]);
    expect(getQ("q-1").rescore).toMatchObject({ status: "failed", failReason: "rejected", note: "partial answers alone may move a score by at most 1 point" });
    expect(client.cancelled).toEqual(["rescore-000000000001"]);
    expect(await marketScore()).toBe(6);
  });

  it.each([1, -1])("allows a move of %i on a partial answer", async (delta) => {
    evaluator.verdict = "partial";
    await answered();
    expect((await move("rescore-000000000001", delta)).status).toBe(201);
    expect(await marketScore()).toBe(6 + delta);
  });

  it("allows two points on an accepted answer", async () => {
    await answered();
    expect((await move("rescore-000000000001", 2)).status).toBe(201);
    expect(await marketScore()).toBe(8);
  });

  it("judges all the answers sent: two partials stay at one point, one accepted among them allows two", async () => {
    evaluator.verdict = "partial";
    await answered("q-1");
    svc.onEvents([errored("rescore-000000000001")]);
    await answered("q-2");
    expect(client.started[1]!.answers.map((a) => a.verdict)).toEqual(["partial", "partial"]);
    expect((await move("rescore-000000000002", 2)).status).toBe(403);
    evaluator.verdict = "accepted";
    await answered("q-3");
    expect(client.started[2]!.answers.map((a) => a.verdict).sort()).toEqual(["accepted", "partial", "partial"]);
    expect((await move("rescore-000000000003", 2)).status).toBe(201);
    expect(await marketScore()).toBe(8);
  });
});

describe("a founder re-answers while a run is in flight", () => {
  const Q2_RUN = "rescore-000000000002";
  const retry = (id: string) => post(`/ideas/${IDEA}/questions/${id}/rescore`);
  const reanswer = (questionId: string, text: string) => post(`/ideas/${IDEA}/answers`, { questionId, answer: text });
  const fids = async (qid: string) => (await latest()).report.findings.filter((f) => f.answer?.questionId === qid).map((f) => f.id);
  const move = async (runId: string, evidenceIds: string[]) => {
    const v = await latest();
    return post(`/reports/${IDEA}/patches`, {
      ideaId: IDEA,
      baseVersion: v.report.version,
      author: { kind: "persona", id: "market", runId },
      reason: "founder answer",
      ops: [{ op: "adjustScore", dimension: "market", delta: 1, rationale: "The answer meets the next band criteria.", evidenceIds }],
    });
  };
  const NEW = "Eleven of twelve shops signed a letter of intent.";
  const BUSY = { status: "failed", dimensionKey: "market", attempts: 0, failReason: "busy" };

  /** q-1 is partial and its own run failed; q-2's run is in flight and carries q-1's first answer. */
  async function q2RunCarriesQ1() {
    evaluator.verdict = "partial";
    await answered("q-1");
    svc.onEvents([errored("rescore-000000000001")]);
    await answered("q-2");
    expect(client.started[1]).toMatchObject({ runId: Q2_RUN, answers: [{ questionId: "q-2" }, { questionId: "q-1" }] });
  }
  /** The new q-1 answer can still be retried, and that run is sent exactly its text and finding. */
  async function expectNewQ1Retryable() {
    expect(getQ("q-1").rescore).toEqual(BUSY);
    const res = await retry("q-1");
    expect(res.status).toBe(202);
    const newest = (await fids("q-1")).at(-1)!;
    expect(newest).toMatch(/-2-0$/);
    expect(client.started.at(-1)!.answers[0]).toMatchObject({ questionId: "q-1", answer: NEW, findingIds: [newest] });
  }

  it("a run that ends done does not mark another question's newer answer weighed", async () => {
    await q2RunCarriesQ1();
    const r = await json<{ rescore: Question["rescore"] }>(await reanswer("q-1", NEW));
    expect(r.rescore).toEqual(BUSY);
    expect((await move(Q2_RUN, await fids("q-2"))).status).toBe(201);
    svc.onEvents([done(Q2_RUN)]);
    expect(getQ("q-2").rescore).toMatchObject({ status: "done", runId: Q2_RUN });
    await expectNewQ1Retryable();
    // q-2 was weighed: only the new q-1 answer goes
    expect(client.started.at(-1)!.answers).toHaveLength(1);
  });

  it("a run that ends unchanged does not mark another question's newer answer weighed", async () => {
    await q2RunCarriesQ1();
    await reanswer("q-1", NEW);
    svc.onEvents([done(Q2_RUN)]);
    expect(getQ("q-2").rescore?.status).toBe("unchanged");
    await expectNewQ1Retryable();
  });

  it("the newer answer also goes along with the next question's run, without a Retry", async () => {
    await q2RunCarriesQ1();
    await reanswer("q-1", NEW);
    svc.onEvents([done(Q2_RUN)]);
    await answered("q-3");
    expect(client.started.at(-1)!.answers.map((a) => [a.questionId, a.answer])).toEqual([["q-3", expect.any(String)], ["q-1", NEW]]);
  });

  it("a newer answer that was rejected gets no re-score state from the run", async () => {
    await q2RunCarriesQ1();
    evaluator.verdict = "rejected";
    await reanswer("q-1", NEW);
    svc.onEvents([done(Q2_RUN)]);
    expect(getQ("q-1").rescore).toBeUndefined();
  });

  it("a run that fails leaves the newer answer retryable", async () => {
    await q2RunCarriesQ1();
    await reanswer("q-1", NEW);
    svc.onEvents([errored(Q2_RUN)]);
    expect(getQ("q-2").rescore).toMatchObject({ status: "failed", failReason: "provider" });
    await expectNewQ1Retryable();
  });

  it("a re-answer after the run ended starts its own run", async () => {
    await q2RunCarriesQ1();
    svc.onEvents([done(Q2_RUN)]);
    expect(getQ("q-1").rescore).toMatchObject({ status: "unchanged", runId: Q2_RUN }); // the first answer was weighed
    const r = await json<{ rescore: Question["rescore"] }>(await reanswer("q-1", NEW));
    expect(r.rescore).toEqual({ status: "running", dimensionKey: "market", runId: "rescore-000000000003", attempts: 1 });
    expect(client.started.at(-1)!.answers.map((a) => [a.questionId, a.answer])).toEqual([["q-1", NEW]]);
  });

  it.each(["done", "unchanged"])("a run that ends %s does not mark its own question's newer answer weighed", async (outcome) => {
    evaluator.verdict = "partial";
    await answered("q-1");
    const RUN = "rescore-000000000001";
    const r = await json<{ rescore: Question["rescore"] }>(await reanswer("q-1", NEW));
    expect(r.rescore).toMatchObject({ status: "running", runId: RUN }); // the state of the run in flight stays until it ends
    if (outcome === "done") expect((await move(RUN, [(await fids("q-1"))[0]!])).status).toBe(201);
    svc.onEvents([done(RUN)]);
    await expectNewQ1Retryable();
  });

  it("a run that fails leaves its own question's newer answer retryable, without the older answer's attempts", async () => {
    evaluator.verdict = "partial";
    await answered("q-1");
    await reanswer("q-1", NEW);
    svc.onEvents([errored("rescore-000000000001")]);
    await expectNewQ1Retryable();
    expect(getQ("q-1").rescore?.attempts).toBe(1);
  });

  it("a newer answer to the run's own question that was rejected ends with no re-score state", async () => {
    evaluator.verdict = "partial";
    await answered("q-1");
    evaluator.verdict = "rejected";
    await reanswer("q-1", NEW);
    svc.onEvents([done("rescore-000000000001")]);
    expect(getQ("q-1").rescore).toBeUndefined();
  });
});

/** The real server (relay, run rows, SQLite), with only Python stubbed. */
function serverOver(path: string) {
  const sqlite = new SqliteRepo(path);
  const s = createServer({
    repo: sqlite,
    engine: defaultEngine(),
    internalToken: TOKEN,
    rescoreClient: client,
    webDist: "/nonexistent-dir-xyz",
    port: 4500,
    fetch: async () => new Response("{}", { status: 404 }), // Python knows no run and digests nothing
    api: { answers: evaluator },
  });
  const send = async (path: string, body?: unknown, internal = true) => {
    const { authorization, ...browser } = H;
    const headers = { ...browser, "x-mye-user": LOCAL_USER_ID, host: "127.0.0.1:4500", ...(internal ? { authorization } : {}) };
    return s.app.request(`/v1${path}`, { headers, ...(body !== undefined ? { method: "POST", body: JSON.stringify(body) } : {}) });
  };
  return { ...s, sqlite, send, close: () => (s.relay.close(), sqlite.close()) };
}

async function realServer(path = ":memory:") {
  const s = serverOver(path);
  const { sqlite, send } = s;
  expect((await send("/ideas", { raw: "Cargo bike rental for small city shops", id: IDEA })).status).toBe(201);
  expect((await send(`/reports/${IDEA}/versions`, skeleton(IDEA))).status).toBe(201);
  let v = 1;
  for (const p of personaPatches(IDEA, SCORED)) expect((await send(`/reports/${IDEA}/patches`, { ...p, baseVersion: v++ })).status).toBe(201);
  const askAnswer = async (id: string) => {
    sqlite.qa.addQuestions(IDEA, [{ by: "redteam", dimension: "Market size", dimensionKey: "market", question: `Question ${id}?`, why: "Needed", rubric: RUBRIC }], TS, () => id);
    const res = await send(`/ideas/${IDEA}/answers`, { questionId: id, answer: "Nine of twelve shops said they would pay." });
    expect(res.status).toBe(200);
    return json<{ rescore?: Question["rescore"] }>(res);
  };
  const runs = async () => json<{ runId: string; state: string; error?: { code: string } }[]>(await send(`/runs?ideaId=${IDEA}`));
  return { ...s, askAnswer, runs };
}

describe("a re-score Python refuses is closed in the run store (real relay)", () => {
  it("429 ends the run row, so the idea does not stay queued, and the note says busy", async () => {
    client.failWith = new RescoreClientError("limit", 429);
    const s = await realServer();
    try {
      const r = await s.askAnswer("q-1");
      expect(r.rescore).toMatchObject({ status: "failed", failReason: "busy" });
      expect(await s.runs()).toEqual([expect.objectContaining({ runId: r.rescore!.runId, state: "error", error: { code: "provider", message: "agents at run limit" } })]);
    } finally {
      s.close();
    }
  });
});

describe("a refusal at the run limit is not an attempt", () => {
  it("Python 429 leaves all three attempts, however often it happens", async () => {
    client.failWith = new RescoreClientError("limit", 429);
    expect((await answered()).rescore).toMatchObject({ status: "failed", failReason: "busy", attempts: 0 });
    for (let i = 0; i < 4; i++) {
      const res = await post(`/ideas/${IDEA}/questions/q-1/rescore`);
      expect(res.status).toBe(202);
      expect((await json<{ rescore: Question["rescore"] }>(res)).rescore).toMatchObject({ status: "failed", failReason: "busy", attempts: 0 });
    }
    client.failWith = undefined;
    expect((await json<{ rescore: Question["rescore"] }>(await post(`/ideas/${IDEA}/questions/q-1/rescore`))).rescore).toMatchObject({ status: "running", attempts: 1 });
  });

  it("a 429 on a retry keeps the attempts already used", async () => {
    await answered();
    svc.onEvents([errored("rescore-000000000001")]);
    client.failWith = new RescoreClientError("limit", 429);
    await post(`/ideas/${IDEA}/questions/q-1/rescore`);
    expect(getQ("q-1").rescore).toMatchObject({ status: "failed", failReason: "busy", attempts: 1 });
  });
});

describe("run replies of a re-score follow the RunStatus contract", () => {
  const checker = () => {
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    addFormats.default(ajv);
    for (const s of Object.values(schemas)) ajv.addSchema(s as object);
    return ajv.getSchema("https://myencubetore.dev/schemas/runs.schema.json#/$defs/RunStatus")!;
  };

  it("run list and run status, while queued and after the end", async () => {
    const check = checker();
    const s = await realServer();
    try {
      const runId = (await s.askAnswer("q-1")).rescore!.runId!;
      const conforms = async (state: string) => {
        for (const r of [(await s.runs())[0], await json(await s.send(`/runs/${runId}`))]) {
          expect(r).toMatchObject({ runId, state });
          expect(check(r), JSON.stringify(check.errors)).toBe(true);
        }
      };
      await conforms("queued");
      s.relay.ingest([done(runId)]);
      await conforms("done");
    } finally {
      s.close();
    }
  });

  it("a run the restart sweep closed", async () => {
    const check = checker();
    const s = await realServer();
    try {
      await s.askAnswer("q-1");
      new RescoreService({ qa: s.sqlite.qa, runs: s.sqlite, client: new StubClient() }).sweep();
      const [r] = await s.runs();
      expect(r).toMatchObject({ state: "error" });
      expect(check(r), JSON.stringify(check.errors)).toBe(true);
    } finally {
      s.close();
    }
  });
});

describe("a terminal event that arrives while the run's patch is being applied", () => {
  const RUN = "rescore-000000000001";
  /** Runs `during` after the patch was authorized and before its version is stored. */
  const whileStoring = (during: () => void, fail?: Error) => {
    const store = repo.appendVersion.bind(repo);
    repo.appendVersion = async (...a) => {
      repo.appendVersion = store;
      during();
      if (fail) throw fail;
      return store(...a);
    };
  };

  it("run.error waits for the apply: the score moved, so the outcome is done and Retry is refused", async () => {
    await answered();
    whileStoring(() => {
      svc.onEvents([errored(RUN)]);
      expect(getQ("q-1").rescore?.status).toBe("running"); // not decided yet
    });
    expect((await rescorePatch(RUN)).status).toBe(201);
    expect(getQ("q-1").rescore).toMatchObject({ status: "done", fromVersion: 10, toVersion: 11, scoreBefore: 6, scoreAfter: 7 });
    expect(svc.inFlight).toBe(0);
    expect(timers[0]!.cleared).toBe(true);
    expect(client.cancelled).toEqual([]); // the Python run is already over
    expect((await post(`/ideas/${IDEA}/questions/q-1/rescore`)).status).toBe(409);
  });

  it("run.done waits too", async () => {
    await answered();
    whileStoring(() => svc.onEvents([done(RUN)]));
    expect((await rescorePatch(RUN)).status).toBe(201);
    expect(getQ("q-1").rescore).toMatchObject({ status: "done", toVersion: 11 });
  });

  it("an apply that fails leaves the event's own outcome and frees the dimension", async () => {
    await answered();
    whileStoring(() => svc.onEvents([errored(RUN)]), new Error("disk full"));
    expect((await rescorePatch(RUN)).status).toBe(500);
    expect(getQ("q-1").rescore).toMatchObject({ status: "failed", failReason: "provider" });
    expect(svc.inFlight).toBe(0);
    expect((await latest()).report.version).toBe(10);
  });

  it("an apply the API refuses leaves the reason of the refusal", async () => {
    await answered();
    const engine = defaultEngine();
    app = createApp({
      repo, qa, answers: evaluator, rescore: svc, internalToken: TOKEN, now: () => new Date(TS),
      engine: { ...engine, assess: (r) => engine.assess(r), applyPatch: async () => {
        svc.onEvents([errored(RUN)]);
        throw new EngineError("invalid", "adjustScore market: refused");
      } },
    });
    expect((await rescorePatch(RUN)).status).toBe(422);
    expect(getQ("q-1").rescore).toMatchObject({ status: "failed", failReason: "rejected", note: expect.stringMatching(/refused/) });
  });
});

describe("only answers that added a finding are sent", () => {
  it("an answer whose evaluator patch failed is not sent and not marked weighed", async () => {
    evaluator.badOp = true;
    expect((await answered("q-1")).patchError).toBeDefined();
    evaluator.badOp = false;
    await answered("q-2");
    expect(client.started[0]!.answers.map((a) => a.questionId)).toEqual(["q-2"]);
    expect((await rescorePatch("rescore-000000000001", { ops: [{ op: "adjustScore", dimension: "market", delta: 1, rationale: "The answer meets the next band criteria.", evidenceIds: client.started[0]!.answers[0]!.findingIds }] })).status).toBe(201);
    svc.onEvents([done("rescore-000000000001")]);
    expect(getQ("q-2").rescore?.status).toBe("done");
    expect(getQ("q-1").rescore).toBeUndefined();
  });

  it("answers without a finding take none of the five places", async () => {
    await answered("q-1");
    svc.onEvents([errored("rescore-000000000001")]);
    evaluator.badOp = true;
    for (let i = 2; i <= 6; i++) await answered(`q-${i}`);
    evaluator.badOp = false;
    await answered("q-7");
    expect(client.started.at(-1)!.answers.map((a) => a.questionId)).toEqual(["q-7", "q-1"]);
  });
});

describe("the note names why a run failed", () => {
  const RUN = "rescore-000000000001";
  it.each([
    ["budget", "run budget reached", { failReason: "budget" }],
    ["validation", "manual score: not re-scored", { failReason: "validation" }],
    ["internal", "RuntimeError", { failReason: "internal" }],
    ["internal", "cancelled", { failReason: "cancelled" }], // Python publishes a cancelled run under the code internal
    ["cancelled", "cancelled", { failReason: "cancelled" }],
    ["provider", "no model provider available", { failReason: "provider" }],
    ["timeout", "timeout after 100s", { failReason: "timeout" }],
    ["validation", "rejected: stale base version", { failReason: "rejected", note: "stale base version" }],
    // rescore.py NO_VALID_CHANGE and NO_DECISION: the persona ended without a patch and without "Unchanged: ..."
    ["validation", "rejected: the reviewer could not file a valid score change", { failReason: "rejected", note: "the reviewer could not file a valid score change" }],
    ["internal", "the reviewer ended without a decision", { failReason: "internal" }],
  ] as const)("run.error %s (%s) is stored as %o", async (code, message, reason) => {
    await answered();
    svc.onEvents([{ runId: RUN, seq: 9, ts: TS, type: "run.error", code, message }]);
    expect(getQ("q-1").rescore).toEqual({ status: "failed", dimensionKey: "market", runId: RUN, attempts: 1, ...reason });
  });
});

describe("Retry while the question changes under it", () => {
  const retry = (id: string) => post(`/ideas/${IDEA}/questions/${id}/rescore`);

  it("409 answering while a new answer to the question is being evaluated; that answer then starts its own run", async () => {
    evaluator.verdict = "partial";
    await answered();
    svc.onEvents([errored("rescore-000000000001")]);
    const evaluate = evaluator.evaluate.bind(evaluator);
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const inside = new Promise<void>((r) => (entered = r));
    evaluator.evaluate = async (r) => (entered(), await gate, evaluate(r));
    const pending = answer("q-1");
    await inside;
    const res = await retry("q-1");
    expect([res.status, (await json<{ code?: string }>(res)).code]).toEqual([409, "answering"]);
    expect(client.started).toHaveLength(1);
    release();
    expect((await json<{ rescore: Question["rescore"] }>(await pending)).rescore).toMatchObject({ status: "running", attempts: 1 });
  });

  it("judges the question as it is after the report was read", async () => {
    await answered();
    svc.onEvents([errored("rescore-000000000001")]);
    const read = repo.getVersion.bind(repo);
    repo.getVersion = async (...a) => {
      const v = await read(...a);
      // another run weighed the answer in the meantime
      qa.setRescore(IDEA, "q-1", { status: "done", dimensionKey: "market", attempts: 1, scoreBefore: 6, scoreAfter: 7 });
      return v;
    };
    const res = await retry("q-1");
    expect([res.status, (await json<{ code?: string }>(res)).code]).toEqual([409, "not_failed"]);
    expect(client.started).toHaveLength(1);
  });
});

describe("a move the score scale swallows whole", () => {
  const RUN = "rescore-000000000001";
  /** Puts market at `score`, then answers q-1 (the run starts on version 12). */
  async function at(score: number) {
    const v = await latest();
    const set = { ideaId: IDEA, baseVersion: v.report.version, author: { kind: "persona", id: "market", runId: "run-1" }, reason: "market score", ops: [{ op: "setScore", dimension: "market", score, rationale: "Meets the band criteria", evidenceIds: ["f-market-market"] }] };
    expect((await post(`/reports/${IDEA}/patches`, set)).status).toBe(201);
    await answered();
    return (await latest()).report;
  }
  const move = async (delta: number) => {
    const fid = (await latest()).report.findings.find((f) => f.answer?.questionId === "q-1")!.id;
    return rescorePatch(RUN, { ops: [{ op: "adjustScore", dimension: "market", delta, rationale: "The answer meets the next band criteria.", evidenceIds: [fid] }] });
  };

  it.each([[10, 2], [1, -1]])("from %d by %d: unchanged at that score and no new version", async (score, delta) => {
    const before = await at(score);
    const res = await move(delta);
    expect(res.status).toBe(200);
    const body = await json<{ version: number; overallBefore: number; overallAfter: number; changed: string[] }>(res);
    expect(body).toMatchObject({ version: before.version, changed: [] });
    expect(body.overallAfter).toBe(body.overallBefore);
    expect((await latest()).report).toEqual(before);
    // still one patch per run
    expect((await move(-delta)).status).toBe(403);
    expect((await latest()).report.version).toBe(before.version);
    svc.onEvents([done(RUN)]);
    expect(getQ("q-1").rescore).toEqual({ status: "unchanged", dimensionKey: "market", runId: RUN, attempts: 1, scoreBefore: score, scoreAfter: score });
  });

  it("a move that is only partly cut still counts", async () => {
    await at(9);
    expect((await move(2)).status).toBe(201);
    svc.onEvents([done(RUN)]);
    expect(getQ("q-1").rescore).toMatchObject({ status: "done", scoreBefore: 9, scoreAfter: 10 });
  });

  it("a timeout or error after the patch was weighed is unchanged too", async () => {
    await at(10);
    expect((await move(1)).status).toBe(200);
    timers[0]!.fn();
    expect(getQ("q-1").rescore).toMatchObject({ status: "unchanged", scoreAfter: 10 });
  });
});

describe("a newer answer with no finding is not offered a Retry", () => {
  it("one that only changed an assumption, given while its question's run is in flight, ends without a re-score state", async () => {
    const v = await latest();
    const add = { ideaId: IDEA, baseVersion: v.report.version, author: { kind: "persona", id: "intake", runId: "run-1" }, reason: "assumption", ops: [{ op: "setAssumption", assumptionId: "A1", status: "open", text: "Shops will pay by the day" }] };
    expect((await post(`/reports/${IDEA}/patches`, add)).status).toBe(201);
    evaluator.verdict = "partial";
    await answered("q-1", { why: "Tests A1" } as QOver);
    const evaluate = evaluator.evaluate.bind(evaluator);
    evaluator.evaluate = async (r) => {
      const e = await evaluate(r);
      return { ...e, patch: { ...e.patch!, ops: [{ op: "setAssumption", assumptionId: "A1", status: "fail" }] } };
    };
    const re = await json<{ version?: number; patchError?: string }>(await answer("q-1"));
    expect(re.patchError).toBeUndefined();
    expect(re.version).toBeDefined(); // the answer did change the report, just not with a finding
    svc.onEvents([errored("rescore-000000000001")]);
    expect(getQ("q-1").rescore).toBeUndefined();
  });
});

describe("migrations tolerate an existing column in migration 9 only", () => {
  const count = (db: Database.Database, sql: string) => (db.prepare(sql).get() as { n: number }).n;

  it("another migration that meets an existing column fails and leaves nothing behind", () => {
    const db = new Database(":memory:");
    migrate(db, MIGRATIONS.slice(0, 7));
    db.exec("ALTER TABLE questions ADD COLUMN dimension_key TEXT");
    expect(() => migrate(db)).toThrow(/duplicate column name/);
    expect(count(db, "SELECT count(*) AS n FROM schema_migrations")).toBe(7);
    db.close();
  });

  it("never runs a migration's statements twice", () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE t (a TEXT, b TEXT)");
    expect(() => migrate(db, ["INSERT INTO t (a) VALUES ('once'); ALTER TABLE t ADD COLUMN b TEXT;"])).toThrow(/duplicate column name/);
    expect(count(db, "SELECT count(*) AS n FROM t")).toBe(0);
    db.close();
  });
});

describe("a patch with a live re-score run id from outside", () => {
  it("is refused with 403 and leaves the run, its attempts and the report alone; the internal caller still gets through", async () => {
    const s = await realServer();
    try {
      const { rescore } = await s.askAnswer("q-1");
      const runId = rescore!.runId!;
      const version = async () => (await json<{ report: Report }>(await s.send(`/reports/${IDEA}/versions/latest`))).report.version;
      const before = await version();
      const patch = (author: Record<string, string>, ops: unknown[]) => ({ ideaId: IDEA, baseVersion: before, author: { ...author, runId }, reason: "founder answer", ops });
      const adjust = [{ op: "adjustScore", dimension: "market", delta: 1, rationale: "The answer meets the next band criteria.", evidenceIds: client.started[0]!.answers[0]!.findingIds }];
      const thesis = [{ op: "setThesis", thesis: "Cargo bikes rented by the hour." }];
      for (const body of [patch({ kind: "founder", id: "founder" }, thesis), patch({ kind: "founder", id: "founder" }, adjust), patch({ kind: "persona", id: "market" }, adjust), patch({ kind: "system", id: "pipeline" }, adjust)]) {
        expect((await s.send(`/reports/${IDEA}/patches`, body, false)).status).toBe(403);
        expect(s.sqlite.qa.getQuestion(IDEA, "q-1")!.rescore).toEqual(rescore); // still running, attempt 1
      }
      expect(client.cancelled).toEqual([]);
      expect(await version()).toBe(before);
      expect((await s.send(`/reports/${IDEA}/patches`, patch({ kind: "persona", id: "market" }, adjust))).status).toBe(201);
      expect(await version()).toBe(before + 1);
    } finally {
      s.close();
    }
  });

  it("the internal caller's own bad patch still ends the run", async () => {
    const s = await realServer();
    try {
      const runId = (await s.askAnswer("q-1")).rescore!.runId!;
      const body = { ideaId: IDEA, baseVersion: 10, author: { kind: "founder", id: "founder", runId }, reason: "founder answer", ops: [{ op: "setThesis", thesis: "Cargo bikes rented by the hour." }] };
      const { version } = (await json<{ report: Report }>(await s.send(`/reports/${IDEA}/versions/latest`))).report;
      expect((await s.send(`/reports/${IDEA}/patches`, { ...body, baseVersion: version })).status).toBe(403);
      expect(s.sqlite.qa.getQuestion(IDEA, "q-1")!.rescore).toMatchObject({ status: "failed", failReason: "rejected", note: expect.stringMatching(/\S/) });
      expect(client.cancelled).toEqual([runId]);
    } finally {
      s.close();
    }
  });
});

describe("an applied move is durable before the run ends", () => {
  let dir: string;
  beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "mye-rescore-"))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  type Server = ReturnType<typeof serverOver>;
  const report = async (s: Server) => (await json<{ report: Report }>(await s.send(`/reports/${IDEA}/versions/latest`))).report;
  const state = (s: Server, id: string) => s.sqlite.qa.getQuestion(IDEA, id)!.rescore;
  const retry = (s: Server, id: string) => s.send(`/ideas/${IDEA}/questions/${id}/rescore`, {});
  const move = async (s: Server, runId: string, evidenceIds: string[]) =>
    s.send(`/reports/${IDEA}/patches`, {
      ideaId: IDEA,
      baseVersion: (await report(s)).version,
      author: { kind: "persona", id: "market", runId },
      reason: "founder answer",
      ops: [{ op: "adjustScore", dimension: "market", delta: 1, rationale: "The answer meets the next band criteria.", evidenceIds }],
    });

  it("a restart before run.done leaves the question done, the score moved once and Retry refused", async () => {
    const path = join(dir, "mye.db");
    const first = await realServer(path);
    const runId = (await first.askAnswer("q-1")).rescore!.runId!;
    const from = (await report(first)).version;
    expect((await move(first, runId, client.started[0]!.answers[0]!.findingIds)).status).toBe(201);
    first.close(); // no run.done: the process is gone
    const s = serverOver(path);
    try {
      expect(state(s, "q-1")).toEqual({ status: "done", dimensionKey: "market", runId, attempts: 1, fromVersion: from, toVersion: from + 1, scoreBefore: 6, scoreAfter: 7 });
      expect((await retry(s, "q-1")).status).toBe(409);
      const r = await report(s);
      expect(r.version).toBe(from + 1);
      expect(r.dimensions.find((d) => d.key === "market")!.score).toBe(7);
      expect(client.started).toHaveLength(1);
    } finally {
      s.close();
    }
  });

  it("another answer the run weighed is durable too", async () => {
    const path = join(dir, "mye.db");
    const first = await realServer(path);
    evaluator.verdict = "partial";
    const q1Run = (await first.askAnswer("q-1")).rescore!.runId!;
    first.relay.ingest([errored(q1Run)]);
    const q2Run = (await first.askAnswer("q-2")).rescore!.runId!;
    expect(client.started[1]!.answers.map((a) => a.questionId)).toEqual(["q-2", "q-1"]);
    expect((await move(first, q2Run, client.started[1]!.answers[1]!.findingIds)).status).toBe(201);
    first.close();
    const s = serverOver(path);
    try {
      expect(state(s, "q-1")).toMatchObject({ status: "done", runId: q2Run, attempts: 1 });
      expect((await retry(s, "q-1")).status).toBe(409);
    } finally {
      s.close();
    }
  });

  it("a run that filed no patch is still failed/interrupted after a restart, and retryable", async () => {
    const path = join(dir, "mye.db");
    const first = await realServer(path);
    await first.askAnswer("q-1");
    first.close();
    const s = serverOver(path);
    try {
      expect(state(s, "q-1")).toMatchObject({ status: "failed", failReason: "interrupted", attempts: 1 });
      expect((await retry(s, "q-1")).status).toBe(202);
    } finally {
      s.close();
    }
  });

  it.each(["done", "timeout"])("an answer given after the move, before the run ends (%s), keeps its own retryable state", async (end) => {
    evaluator.verdict = "partial";
    await answered("q-1");
    expect((await rescorePatch("rescore-000000000001")).status).toBe(201);
    const re = await json<{ rescore: Question["rescore"] }>(await answer("q-1"));
    const busy = { status: "failed", dimensionKey: "market", attempts: 0, failReason: "busy" };
    expect(re.rescore).toEqual(busy);
    if (end === "done") svc.onEvents([done("rescore-000000000001")]);
    else timers[0]!.fn();
    expect(getQ("q-1").rescore).toEqual(busy);
    expect((await post(`/ideas/${IDEA}/questions/q-1/rescore`)).status).toBe(202);
  });
});

describe("a malformed stored re-score", () => {
  const BAD = ["{not json", "", "null", "7", "[]", "{}", '{"status":"running"'];

  function seeded() {
    const sqlite = new SqliteRepo(":memory:");
    const ids = [...BAD.map((_, i) => `bad-${i}`), "good"];
    let n = 0;
    sqlite.qa.addQuestions(IDEA, ids.map((id) => ({ by: "market" as const, dimension: "Market size", dimensionKey: "market" as const, question: `${id}?`, why: "w", rubric: RUBRIC })), TS, () => ids[n++]!);
    BAD.forEach((raw, i) => sqlite.db.prepare("UPDATE questions SET rescore_json = ? WHERE id = ?").run(raw, `bad-${i}`));
    sqlite.qa.setRescore(IDEA, "good", { status: "running", dimensionKey: "market", attempts: 1 });
    return sqlite;
  }

  it("reads as no re-score state", () => {
    const sqlite = seeded();
    try {
      for (const q of sqlite.qa.listQuestions(IDEA).filter((q) => q.id !== "good")) expect(q, q.id).not.toHaveProperty("rescore");
      expect(sqlite.qa.getQuestion(IDEA, "bad-0")).not.toHaveProperty("rescore");
    } finally {
      sqlite.close();
    }
  });

  it("does not stop the API from starting, and the questions route answers", async () => {
    const sqlite = seeded();
    try {
      await sqlite.createIdea({ id: IDEA, userId: LOCAL_USER_ID, raw: "Cargo bike rental for small city shops", stage: "dd", currentVersion: 0, createdAt: TS });
      const s = createServer({ repo: sqlite, engine: defaultEngine(), internalToken: TOKEN, rescoreClient: new StubClient(), webDist: "/nonexistent-dir-xyz", port: 4500 });
      const res = await s.app.request(`/v1/ideas/${IDEA}/questions`, { headers: { ...H, "x-mye-user": LOCAL_USER_ID, host: "127.0.0.1:4500" } });
      s.relay.close();
      expect(res.status).toBe(200);
      const { questions } = await json<{ questions: Question[] }>(res);
      expect(questions.filter((q) => q.rescore).map((q) => [q.id, q.rescore!.failReason])).toEqual([["good", "interrupted"]]);
    } finally {
      sqlite.close();
    }
  });
});

describe("a store that throws while a re-score starts", () => {
  it.each(["the run", "the question state"])("storing %s: the answer stands and the dimension is free again", async (what) => {
    let thrown = false;
    const once = () => {
      if (thrown) return;
      thrown = true;
      throw new Error("disk full");
    };
    svc = mkService(what === "the run" ? { runs: { putRun: once } } : {});
    app = mkApp();
    if (what !== "the run") {
      const set = qa.setRescore.bind(qa);
      qa.setRescore = (...a) => (once(), set(...a));
    }
    const first = await answered("q-1");
    expect(first.question.status).toBe("accepted");
    expect(first.rescore).toBeUndefined();
    expect(svc.inFlight).toBe(0);
    expect(client.started).toHaveLength(0);
    expect(timers).toHaveLength(0);
    // a run row that was stored is closed, so the idea does not stay queued
    expect(failed).toEqual(what === "the run" ? [] : ["rescore-000000000001"]);
    expect((await answered("q-2")).rescore).toMatchObject({ status: "running", runId: "rescore-000000000002" });
  });
});

describe("typed reasons on a new re-score state", () => {
  const RUN = "rescore-000000000001";
  const ev = (code: string, message: string, extra: object = {}): RunEvent => ({ runId: RUN, seq: 9, ts: TS, type: "run.error", code, message, ...extra }) as RunEvent;
  const failedState = { status: "failed", dimensionKey: "market", runId: RUN, attempts: 1 };

  it("run.error reason no_finding is stored as failReason no_finding", async () => {
    await answered();
    svc.onEvents([ev("validation", "the answers added no finding to the report: nothing new to weigh", { reason: "no_finding" })]);
    expect(getQ("q-1").rescore).toEqual({ ...failedState, failReason: "no_finding" });
  });

  it("a rejection keeps only its detail in note", async () => {
    await answered();
    svc.onEvents([ev("validation", `rejected: ${"x".repeat(250)}`)]);
    expect(getQ("q-1").rescore).toEqual({ ...failedState, failReason: "rejected", note: "x".repeat(200) });
  });
});

describe("a row stored before the typed reasons", () => {
  const base = { dimensionKey: "market", attempts: 1 };
  const FAILS = ["busy", "provider", "timeout", "interrupted", "cancelled", "budget", "validation", "internal"];
  const ROWS: [stored: object, read: object][] = [
    ...["legacy-report", "unassessed", "manual-score"].map((n): [object, object] => [{ status: "skipped", note: n }, { status: "skipped", skipReason: n }]),
    ...FAILS.map((n): [object, object] => [{ status: "failed", note: n }, { status: "failed", failReason: n }]),
    [{ status: "failed", note: "rejected: stale base version" }, { status: "failed", failReason: "rejected", note: "stale base version" }],
    // no skip value exists for it, so it stays as stored and reads as the generic text
    [{ status: "skipped", note: "no-dimension" }, { status: "skipped", note: "no-dimension" }],
    [{ status: "failed", note: "something else" }, { status: "failed", note: "something else" }],
    // a new row is read as it is
    [{ status: "failed", failReason: "rejected", note: "busy" }, { status: "failed", failReason: "rejected", note: "busy" }],
  ];

  it("loads with the new fields, valid against the contract, and the database is not rewritten", () => {
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    addFormats.default(ajv);
    for (const s of Object.values(schemas)) ajv.addSchema(s as object);
    const check = ajv.getSchema("https://myencubetore.dev/schemas/qa.schema.json#/$defs/Rescore")!;
    const sqlite = new SqliteRepo(":memory:");
    try {
      let n = 0;
      sqlite.qa.addQuestions(IDEA, ROWS.map((_, i) => ({ by: "market" as const, dimension: "Market size", dimensionKey: "market" as const, question: `${i}?`, why: "w", rubric: RUBRIC })), TS, () => `q-${n++}`);
      const raw = ROWS.map(([stored]) => JSON.stringify({ ...base, ...stored }));
      raw.forEach((r, i) => sqlite.db.prepare("UPDATE questions SET rescore_json = ? WHERE id = ?").run(r, `q-${i}`));
      sqlite.qa.listQuestions(IDEA).forEach((q, i) => {
        expect(q.rescore, raw[i]).toEqual({ ...base, ...ROWS[i]![1] });
        expect(check(q.rescore), JSON.stringify(check.errors)).toBe(true);
      });
      expect(sqlite.db.prepare("SELECT rescore_json FROM questions ORDER BY rowid").pluck().all()).toEqual(raw);
    } finally {
      sqlite.close();
    }
  });
});

describe("the run list of an idea when re-scores are many", () => {
  const at = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();

  it("keeps the newest 50 other runs and the newest 50 re-scores, newest first", () => {
    const sqlite = new SqliteRepo(":memory:");
    try {
      const put = (id: string, n: number, status: Record<string, unknown> = {}) => sqlite.putRun({ id, ideaId: IDEA, userId: "u1", state: "done", status, createdAt: at(n), updatedAt: at(n) });
      for (let i = 0; i < 52; i++) put(`run-${i}`, i);
      put("turn-1", 100, { kind: "chat" });
      for (let i = 0; i < 60; i++) put(`rescore-${i}`, 200 + i, { kind: "rescore" });
      const ids = sqlite.listRunsForIdea("u1", IDEA).map((r) => r.id);
      const newest = (prefix: string, last: number) => Array.from({ length: 50 }, (_, i) => `${prefix}-${last - i}`);
      expect(ids).toEqual([...newest("rescore", 59), ...newest("run", 51)]);
    } finally {
      sqlite.close();
    }
  });
});
