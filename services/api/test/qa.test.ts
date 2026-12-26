import { beforeEach, describe, expect, it } from "vitest";
import type { AnswerVerdict, EvaluateAnswerRequest, EvaluateAnswerResponse, ProposedQuestion, ReportPatch, RunEvent } from "@mye/contracts";
import { createApp } from "../src/app.js";
import { EvaluatorError, httpAnswerEvaluator, type AnswerEvaluator } from "../src/answers.js";
import { MIGRATIONS } from "../src/db/migrations.js";
import { InMemoryQaRepo } from "../src/qa-repo.js";
import { EventRelay } from "../src/relay/index.js";
import { InMemoryRepo } from "../src/repo.js";
import { SqliteRepo } from "../src/repo-sqlite.js";
import { createServer } from "../src/server.js";
import { seedReadyIdea } from "./ready-idea.js";
import { fakeEngine, report1 } from "./fixtures.js";

const TOKEN = "fake-token-0000000000000000000000000000";
const H = { authorization: `Bearer ${TOKEN}`, "x-mye-user": "u1", "content-type": "application/json" };
const TS = "2026-12-22T00:00:00.000Z";
const RUBRIC: [string, string, string, string] = ["Names a buyer", "Gives a number", "States a source", "Names a next step"];
const proposed = (question: string, by: ProposedQuestion["by"] = "compliance"): ProposedQuestion => ({ by, dimension: "regulatory", question, why: "Needed for diligence", rubric: RUBRIC });
const verdictOf = (verdict: AnswerVerdict["verdict"], questionId = "q-1"): AnswerVerdict => ({
  questionId,
  verdict,
  summary: "Looks fine.",
  checks: RUBRIC.map((check) => ({ check, passed: verdict !== "rejected", note: "ok" })) as AnswerVerdict["checks"],
});

class FakeEvaluator implements AnswerEvaluator {
  calls: EvaluateAnswerRequest[] = [];
  constructor(public respond: (r: EvaluateAnswerRequest) => EvaluateAnswerResponse | Promise<EvaluateAnswerResponse>) {}
  async evaluate(r: EvaluateAnswerRequest) {
    this.calls.push(r);
    return this.respond(r);
  }
}

let app: ReturnType<typeof createApp>;
let qa: InMemoryQaRepo;
let evaluator: FakeEvaluator;
let qid: string;
const call = (path: string, init: RequestInit = {}) => app.request(`/v1${path}`, { headers: H, ...init });
const post = (path: string, body: unknown) => call(path, { method: "POST", body: JSON.stringify(body) });
const answer = (questionId: string, text = "Nine of twelve bakeries said they would pay.") => post("/ideas/shiftplate/answers", { questionId, answer: text });

beforeEach(async () => {
  qa = new InMemoryQaRepo();
  evaluator = new FakeEvaluator((r) => ({ verdict: verdictOf("accepted", r.question.id) }));
  app = createApp({ repo: new InMemoryRepo(), engine: fakeEngine, internalToken: TOKEN, newId: () => "shiftplate", qa, answers: evaluator, now: () => new Date(TS) });
  await post("/ideas", { raw: "Hospital canteen surplus for night-shift staff" });
  await post("/reports/shiftplate/versions", report1);
  qid = qa.addQuestions("shiftplate", [{ ...proposed("Who carries the liability?"), why: "Tests assumption A4 about liability" }], TS, () => "q-1")[0]!.id;
});

describe("GET /v1/ideas/:id/questions", () => {
  it("lists the idea's questions", async () => {
    const res = await call("/ideas/shiftplate/questions");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ideaId: string; questions: { id: string; status: string }[] };
    expect(body.ideaId).toBe("shiftplate");
    expect(body.questions).toMatchObject([{ id: "q-1", status: "open", by: "compliance" }]);
  });
  it("404s for an unknown idea and 501s without a store", async () => {
    expect((await call("/ideas/nope-idea/questions")).status).toBe(404);
    const bare = createApp({ repo: new InMemoryRepo(), engine: fakeEngine, internalToken: TOKEN, newId: () => "shiftplate" });
    await bare.request("/v1/ideas", { method: "POST", headers: H, body: JSON.stringify({ raw: "Hospital canteen surplus for night-shift staff" }) });
    expect((await bare.request("/v1/ideas/shiftplate/questions", { headers: H })).status).toBe(501);
  });
});

describe("POST /v1/ideas/:id/answers", () => {
  it("accepts an answer without a patch", async () => {
    const res = await answer(qid);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { verdict: AnswerVerdict; question: { status: string; answer: { answer: string; answeredAt: string; verdict: AnswerVerdict } }; version?: number };
    expect(body.verdict.verdict).toBe("accepted");
    expect(body.version).toBeUndefined();
    expect(body.question.status).toBe("accepted");
    expect(body.question.answer).toMatchObject({ answer: "Nine of twelve bakeries said they would pay.", answeredAt: TS });
    expect(evaluator.calls[0]).toMatchObject({ ideaId: "shiftplate", answer: expect.any(String) });
    expect(evaluator.calls[0]!.report.version).toBe(1);
    // listed with its answer
    const list = (await (await call("/ideas/shiftplate/questions")).json()) as { questions: { status: string }[] };
    expect(list.questions[0]!.status).toBe("accepted");
  });

  it("applies the returned patch through the API and rebases baseVersion", async () => {
    evaluator.respond = (r) => ({
      verdict: verdictOf("accepted", r.question.id),
      patch: {
        ideaId: "shiftplate",
        baseVersion: 99, // wrong on purpose: the API rebases
        author: { kind: "persona", id: "compliance" },
        reason: "Founder answer",
        ops: [
          { op: "addFinding", finding: { id: "f-compliance-a-q-1-0", persona: "compliance", dimension: "regulatory", text: "Founder: liability sits with the food business operator.", grounding: { kind: "estimate", method: "founder answer" }, founderInput: true } },
          { op: "setAssumption", assumptionId: "A4", status: "pass" },
        ],
      },
    });
    const res = await answer(qid);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { verdict: AnswerVerdict; version: number; patchError?: string };
    expect(body.version).toBe(2);
    expect(body.verdict.patchVersion).toBe(2);
    expect(body.patchError).toBeUndefined();
    const latest = (await (await call("/reports/shiftplate/versions/latest")).json()) as { report: { findings: { founderInput?: boolean }[]; assumptions: { status: string }[] } };
    expect(latest.report.findings[0]!.founderInput).toBe(true);
    expect(latest.report.assumptions[0]!.status).toBe("pass");
  });

  it("rejects ops outside the allow-list (422) and keeps the question answerable", async () => {
    evaluator.respond = (r) => ({
      verdict: verdictOf("accepted", r.question.id),
      patch: {
        ideaId: "shiftplate",
        baseVersion: 1,
        author: { kind: "persona", id: "compliance" },
        reason: "Founder answer",
        ops: [{ op: "setThesis", thesis: "A thesis the model smuggled in." }],
      },
    });
    const body = (await (await answer(qid)).json()) as { patchError?: string; version?: number; question: { status: string } };
    expect(body.patchError).toContain("setThesis");
    expect(body.version).toBeUndefined();
    expect(body.question.status).toBe("answered");
  });

  it("maps verdicts to statuses and lets a partial answer be improved", async () => {
    evaluator.respond = (r) => ({ verdict: verdictOf("partial", r.question.id) });
    expect(((await (await answer(qid)).json()) as { question: { status: string } }).question.status).toBe("answered");
    evaluator.respond = (r) => ({ verdict: verdictOf("rejected", r.question.id) });
    expect(((await (await answer(qid)).json()) as { question: { status: string } }).question.status).toBe("rejected");
    evaluator.respond = (r) => ({ verdict: verdictOf("accepted", r.question.id) });
    expect(((await (await answer(qid)).json()) as { question: { status: string } }).question.status).toBe("accepted");
    expect((await answer(qid)).status).toBe(409); // accepted is final
  });

  it("stores the verdict and reports patchError when the patch is rejected", async () => {
    evaluator.respond = (r) => ({
      verdict: verdictOf("accepted", r.question.id),
      patch: {
        ideaId: "shiftplate",
        baseVersion: 1,
        author: { kind: "persona", id: "compliance" },
        reason: "Founder answer",
        // the finding names another persona than the author (the dimension is the question's own, whatever the evaluator sends)
        ops: [{ op: "addFinding", finding: { id: "f-x", persona: "intel", dimension: "competition", text: "Out of scope finding.", grounding: { kind: "estimate", method: "founder answer" }, founderInput: true } }],
      },
    });
    const res = await answer(qid);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { verdict: AnswerVerdict; version?: number; patchError?: string; question: { status: string } };
    expect(body.version).toBeUndefined();
    expect(body.patchError).toMatch(/not permitted/);
    expect(body.verdict.patchVersion).toBeUndefined();
    expect(body.question.status).toBe("answered"); // a failed patch does not close the question
    const versions = (await (await call("/reports/shiftplate/versions")).json()) as unknown[];
    expect(versions).toHaveLength(1);
  });

  const findingPatch = (id = "f-x"): ReportPatch => ({
    ideaId: "shiftplate",
    baseVersion: 1,
    author: { kind: "persona", id: "compliance" },
    reason: "Founder answer",
    ops: [{ op: "addFinding", finding: { id, persona: "compliance", dimension: "regulatory", text: "Founder: liability is covered.", grounding: { kind: "estimate", method: "founder answer" }, founderInput: true } }],
  });

  it("keeps the question answerable when the patch collides, and the retry works", async () => {
    // The report moves during evaluation and already holds the id this attempt will use.
    evaluator.respond = async (r) => {
      await post("/reports/shiftplate/patches", {
        ideaId: "shiftplate",
        baseVersion: 1,
        author: { kind: "persona", id: "compliance", runId: "run-1" },
        reason: "parallel change",
        ops: [{ op: "addFinding", finding: { id: "f-compliance-a-q-1-1-0", persona: "compliance", text: "Already there.", grounding: { kind: "estimate", method: "x test" } } }],
      });
      return { verdict: verdictOf("accepted", r.question.id), patch: findingPatch() };
    };
    const first = (await (await answer(qid)).json()) as { patchError?: string; version?: number; question: { status: string } };
    expect(first.version).toBeUndefined();
    expect(first.patchError).toMatch(/duplicate finding id/);
    expect(first.question.status).toBe("answered");
    evaluator.respond = (r) => ({ verdict: verdictOf("accepted", r.question.id), patch: findingPatch() });
    const retry = (await (await answer(qid)).json()) as { version?: number; patchError?: string; question: { status: string } };
    expect(retry.patchError).toBeUndefined();
    expect(retry.version).toBe(3);
    expect(retry.question.status).toBe("accepted");
    const latest = (await (await call("/reports/shiftplate/versions/latest")).json()) as { report: { findings: { id: string; founderInput?: boolean }[] } };
    expect(latest.report.findings.map((f) => f.id)).toContain("f-compliance-a-q-1-2-0");
  });

  it("only lets answers touch assumptions the persona tests, and pass only when accepted", async () => {
    qa.addQuestions("shiftplate", [proposed("Unrelated question about pricing?")], TS, () => "q-2");
    const flip = (status: "pass" | "fail"): ReportPatch => ({
      ideaId: "shiftplate", baseVersion: 1, author: { kind: "persona", id: "compliance" }, reason: "Founder answer",
      ops: [{ op: "setAssumption", assumptionId: "A4", status }, ...findingPatch().ops],
    });
    // q-2 never references A4: the flip is dropped, the finding still lands
    evaluator.respond = (r) => ({ verdict: verdictOf("accepted", r.question.id), patch: flip("pass") });
    const a = (await (await post("/ideas/shiftplate/answers", { questionId: "q-2", answer: "fine" })).json()) as { version?: number };
    expect(a.version).toBe(2);
    let latest = (await (await call("/reports/shiftplate/versions/latest")).json()) as { report: { assumptions: { status: string }[] } };
    expect(latest.report.assumptions[0]!.status).toBe("open");
    // q-1 references A4 but a partial verdict may not pass it
    evaluator.respond = (r) => ({ verdict: verdictOf("partial", r.question.id), patch: flip("pass") });
    await answer(qid);
    latest = (await (await call("/reports/shiftplate/versions/latest")).json()) as { report: { assumptions: { status: string }[] } };
    expect(latest.report.assumptions[0]!.status).toBe("open");
    // ... while an accepted verdict may
    evaluator.respond = (r) => ({ verdict: verdictOf("accepted", r.question.id), patch: flip("pass") });
    await answer(qid);
    latest = (await (await call("/reports/shiftplate/versions/latest")).json()) as { report: { assumptions: { status: string }[] } };
    expect(latest.report.assumptions[0]!.status).toBe("pass");
  });

  it("applies no patch for a rejected verdict, and an empty filtered patch is not an error", async () => {
    evaluator.respond = (r) => ({ verdict: verdictOf("rejected", r.question.id), patch: findingPatch() });
    const body = (await (await answer(qid)).json()) as { version?: number; patchError?: string };
    expect(body.version).toBeUndefined();
    expect(body.patchError).toBeUndefined();
    qa.addQuestions("shiftplate", [proposed("Unrelated?")], TS, () => "q-3");
    evaluator.respond = (r) => ({
      verdict: verdictOf("partial", r.question.id),
      patch: { ideaId: "shiftplate", baseVersion: 1, author: { kind: "persona", id: "compliance" }, reason: "Founder answer", ops: [{ op: "setAssumption", assumptionId: "A4", status: "fail", text: "renamed by the model" }] },
    });
    const empty = (await (await post("/ideas/shiftplate/answers", { questionId: "q-3", answer: "x" })).json()) as { version?: number; patchError?: string };
    expect(empty.version).toBeUndefined();
    expect(empty.patchError).toBeUndefined();
  });

  it("caps answers at 3 attempts per question", async () => {
    evaluator.respond = (r) => ({ verdict: verdictOf("rejected", r.question.id) });
    for (let i = 0; i < 3; i++) expect((await answer(qid)).status).toBe(200);
    const res = await answer(qid);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("too many attempts");
    expect(evaluator.calls).toHaveLength(3);
  });

  it("returns 502 when the evaluator fails and leaves the question open", async () => {
    evaluator.respond = () => {
      throw new EvaluatorError("answer evaluator unreachable");
    };
    expect((await answer(qid)).status).toBe(502);
    expect(qa.getQuestion("shiftplate", qid)!.status).toBe("open");
  });

  it("rejects bad bodies, unknown questions and a missing report", async () => {
    expect((await post("/ideas/shiftplate/answers", { questionId: qid })).status).toBe(400);
    expect((await post("/ideas/shiftplate/answers", { questionId: qid, answer: "" })).status).toBe(400);
    expect((await post("/ideas/shiftplate/answers", { questionId: qid, answer: "x".repeat(4001) })).status).toBe(400);
    expect((await post("/ideas/shiftplate/answers", { questionId: qid, answer: "ok", extra: 1 })).status).toBe(400);
    expect((await call("/ideas/shiftplate/answers", { method: "POST", body: "{" })).status).toBe(400);
    expect((await answer("q-other")).status).toBe(404);
    expect((await post("/ideas/nope-idea/answers", { questionId: qid, answer: "ok" })).status).toBe(404);
    const other = createApp({ repo: new InMemoryRepo(), engine: fakeEngine, internalToken: TOKEN, newId: () => "fresh-idea", qa, answers: evaluator });
    await other.request("/v1/ideas", { method: "POST", headers: H, body: JSON.stringify({ raw: "Another idea about something else" }) });
    qa.addQuestions("fresh-idea", [proposed("Anything?")], TS, () => "q-fresh");
    expect((await other.request("/v1/ideas/fresh-idea/answers", { method: "POST", headers: H, body: JSON.stringify({ questionId: "q-fresh", answer: "yes" }) })).status).toBe(409);
    // a question of another idea is not found here
    expect((await other.request("/v1/ideas/fresh-idea/answers", { method: "POST", headers: H, body: JSON.stringify({ questionId: qid, answer: "yes" }) })).status).toBe(404);
  });

  it("refuses a second answer while one is being evaluated", async () => {
    let release!: () => void;
    evaluator.respond = (r) => new Promise((res) => (release = () => res({ verdict: verdictOf("partial", r.question.id) })));
    const first = answer(qid);
    await new Promise((r) => setTimeout(r, 5));
    expect((await answer(qid)).status).toBe(409);
    release();
    expect((await first).status).toBe(200);
  });

  it("answers 501 without an evaluator", async () => {
    const bare = createApp({ repo: new InMemoryRepo(), engine: fakeEngine, internalToken: TOKEN, newId: () => "shiftplate", qa });
    await bare.request("/v1/ideas", { method: "POST", headers: H, body: JSON.stringify({ raw: "Hospital canteen surplus for night-shift staff" }) });
    expect((await bare.request("/v1/ideas/shiftplate/answers", { method: "POST", headers: H, body: "{}" })).status).toBe(501);
  });
});

describe("SqliteRepo questions", () => {
  it("runs the questions migration and dedupes (by, question) per idea", () => {
    const repo = new SqliteRepo(":memory:");
    try {
      expect(MIGRATIONS.length).toBeGreaterThanOrEqual(2);
      expect((repo.db.prepare("SELECT count(*) AS c FROM schema_migrations").get() as { c: number }).c).toBe(MIGRATIONS.length);
      let n = 0;
      const id = () => `q-${++n}`;
      expect(repo.qa.addQuestions("idea-a", [proposed("Who pays?"), proposed("who  pays?"), proposed("Who pays?", "customer")], TS, id)).toHaveLength(2);
      expect(repo.qa.addQuestions("idea-a", [proposed("Who pays?")], TS, id)).toHaveLength(0);
      expect(repo.qa.addQuestions("idea-b", [proposed("Who pays?")], TS, id)).toHaveLength(1);
      const list = repo.qa.listQuestions("idea-a");
      expect(list.map((q) => [q.by, q.question, q.status])).toEqual([["compliance", "Who pays?", "open"], ["customer", "Who pays?", "open"]]);
      expect(list[0]!.rubric).toEqual(RUBRIC);
      const done = repo.qa.recordAnswer("idea-a", list[0]!.id, { answer: "yes", answeredAt: TS, verdict: verdictOf("accepted", list[0]!.id) }, "accepted");
      expect(done).toMatchObject({ status: "accepted", answer: { answer: "yes" } });
      expect(repo.qa.recordAnswer("idea-a", list[0]!.id, { answer: "again", answeredAt: TS }, "answered")).toBeNull();
      expect(repo.qa.recordAnswer("idea-a", "missing", { answer: "x", answeredAt: TS }, "answered")).toBeNull();
      expect(repo.qa.getQuestion("idea-a", "missing")).toBeNull();
      expect(repo.qa.getQuestion("idea-b", list[0]!.id)).toBeNull();
    } finally {
      repo.close();
    }
  });

  it("caps questions per idea", () => {
    const repo = new SqliteRepo(":memory:");
    const mem = new InMemoryQaRepo();
    try {
      const many = Array.from({ length: 510 }, (_, i) => proposed(`Question number ${i}?`));
      let n = 0;
      expect(repo.qa.addQuestions("idea-a", many, TS, () => `q-${++n}`)).toHaveLength(500);
      expect(mem.addQuestions("idea-a", many, TS, () => `q-${++n}`)).toHaveLength(500);
    } finally {
      repo.close();
    }
  });

  it("InMemoryQaRepo mirrors answer semantics", () => {
    const mem = new InMemoryQaRepo();
    mem.addQuestions("idea-a", [proposed("Who pays?")], TS, () => "q-1");
    expect(mem.addQuestions("idea-a", [proposed("who pays?")], TS, () => "q-2")).toHaveLength(0);
    expect(mem.recordAnswer("idea-a", "q-1", { answer: "a", answeredAt: TS }, "accepted")?.status).toBe("accepted");
    expect(mem.recordAnswer("idea-a", "q-1", { answer: "b", answeredAt: TS }, "answered")).toBeNull();
    expect(mem.getQuestion("idea-a", "nope")).toBeNull();
  });
});

describe("relay persistence of run.done questions", () => {
  let repo: SqliteRepo;
  let relay: EventRelay;
  beforeEach(() => {
    repo = new SqliteRepo(":memory:");
    relay = new EventRelay(repo, { maxQueue: 50 });
  });
  const started = (runId: string): RunEvent => ({ runId, seq: 0, ts: TS, type: "run.started", mode: "pipeline", agents: ["compliance"] }) as RunEvent;
  const done = (runId: string, questions?: ProposedQuestion[]): RunEvent => ({ runId, seq: 1, ts: TS, type: "run.done", tokensIn: 1, tokensOut: 1, costUsd: 0, ...(questions ? { questions } : {}) }) as RunEvent;
  const putRun = (id: string, ideaId: string) => repo.putRun({ id, ideaId, userId: "local", state: "queued", status: {}, createdAt: TS, updatedAt: TS });

  it("stores questions as open Questions of the run's idea, deduped across runs", () => {
    putRun("run-1", "shiftplate");
    relay.ingest([started("run-1"), done("run-1", [proposed("Who carries the liability?"), proposed("Who carries the liability?"), proposed("Which license?")])]);
    const list = repo.qa.listQuestions("shiftplate");
    expect(list.map((q) => q.question)).toEqual(["Who carries the liability?", "Which license?"]);
    expect(list.every((q) => q.status === "open" && q.ideaId === "shiftplate" && /^q-[A-Za-z0-9-]+$/.test(q.id))).toBe(true);
    putRun("run-2", "shiftplate");
    relay.ingest([started("run-2"), done("run-2", [proposed("Which license?"), proposed("New question here?")])]);
    expect(repo.qa.listQuestions("shiftplate")).toHaveLength(3);
    relay.close();
    repo.close();
  });

  it("holds questions of a run with an unknown idea and stores them when the idea id arrives", () => {
    relay.ingest([started("run-9"), done("run-9", [proposed("Orphan question?")])]);
    expect(repo.qa.listQuestions("shiftplate")).toEqual([]);
    relay.adoptQuestions("run-9", "shiftplate");
    expect(repo.qa.listQuestions("shiftplate").map((q) => q.question)).toEqual(["Orphan question?"]);
    relay.adoptQuestions("run-9", "shiftplate"); // nothing left to adopt
    relay.adoptQuestions("run-none", "shiftplate");
    expect(repo.qa.listQuestions("shiftplate")).toHaveLength(1);
    relay.close();
    repo.close();
  });

  it("bounds the held questions and warns without question text", () => {
    const warns: string[] = [];
    const orig = console.warn;
    console.warn = (m: string) => void warns.push(m);
    try {
      for (let i = 0; i < 40; i++) relay.ingest([started(`run-h${i}`), done(`run-h${i}`, [proposed("Secret-ish question text?")])]);
    } finally {
      console.warn = orig;
    }
    expect(warns.length).toBeGreaterThan(0);
    expect(warns.join("")).not.toMatch(/Secret-ish/);
    relay.adoptQuestions("run-h0", "shiftplate"); // evicted
    expect(repo.qa.listQuestions("shiftplate")).toEqual([]);
    relay.adoptQuestions("run-h39", "shiftplate");
    expect(repo.qa.listQuestions("shiftplate")).toHaveLength(1);
    relay.close();
    repo.close();
  });

  it("does not fail ingestion when storing questions throws", () => {
    putRun("run-1", "shiftplate");
    const orig = console.warn;
    console.warn = () => undefined;
    repo.qa.addQuestions = () => {
      throw new Error("disk");
    };
    try {
      expect(relay.ingest([started("run-1"), done("run-1", [proposed("Anything?")])])).toBe(2);
    } finally {
      console.warn = orig;
    }
    relay.close();
    repo.close();
  });

  it("ignores run.done without questions or for a run with an unknown idea", () => {
    putRun("run-1", "shiftplate");
    relay.ingest([started("run-1"), done("run-1")]);
    relay.ingest([started("run-9"), done("run-9", [proposed("Orphan question?")])]);
    expect(repo.qa.listQuestions("shiftplate")).toEqual([]);
    expect(repo.qa.listQuestions("unknown")).toEqual([]);
    expect(repo.qa.attempts("shiftplate", "nope")).toBe(0);
    relay.close();
    repo.close();
  });
});

describe("httpAnswerEvaluator", () => {
  const input = (): EvaluateAnswerRequest => ({
    ideaId: "shiftplate",
    question: { id: "q-1", ideaId: "shiftplate", by: "compliance", dimension: "regulatory", question: "Who?", why: "Because", rubric: RUBRIC, status: "open", createdAt: TS },
    answer: "me",
    report: report1,
  });
  const reply = (status: number, body: unknown): typeof fetch => (async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status })) as typeof fetch;

  it("posts to the internal route with the bearer token and validates the reply", async () => {
    let seen: { url: string; auth: string | null; body: string } | undefined;
    const fetchFn = (async (url: string, init: RequestInit) => {
      seen = { url, auth: new Headers(init.headers).get("authorization"), body: init.body as string };
      return new Response(JSON.stringify({ verdict: verdictOf("partial") }), { status: 200 });
    }) as unknown as typeof fetch;
    const out = await httpAnswerEvaluator({ agentsUrl: "http://127.0.0.1:4600/", internalToken: TOKEN, fetch: fetchFn }).evaluate(input());
    expect(out.verdict.verdict).toBe("partial");
    expect(seen).toMatchObject({ url: "http://127.0.0.1:4600/internal/answers/evaluate", auth: `Bearer ${TOKEN}` });
    expect(JSON.parse(seen!.body).question.id).toBe("q-1");
  });

  it("raises EvaluatorError for unreachable, error status, bad JSON and invalid verdicts", async () => {
    const make = (f: typeof fetch) => httpAnswerEvaluator({ agentsUrl: "http://127.0.0.1:4600", internalToken: undefined, fetch: f }).evaluate(input());
    await expect(make((async () => Promise.reject(new Error("ECONNREFUSED"))) as typeof fetch)).rejects.toThrow(/unreachable/);
    await expect(make(reply(502, { error: "evaluation failed with detail" }))).rejects.toThrow(/^Error: answer evaluator returned 502$|^answer evaluator returned 502$/);
    await expect(make(reply(500, "<html>boom sk-test-0000000000000000"))).rejects.not.toThrow(/sk-test/);
    await expect(make(reply(200, "not json"))).rejects.toThrow(/invalid JSON/);
    await expect(make(reply(200, { verdict: { questionId: "q-1" } }))).rejects.toThrow(/invalid verdict/);
  });
});

describe("server wiring", () => {
  it("stores questions that arrived before the run's idea id was attached", async () => {
    const repo = new SqliteRepo(":memory:");
    const fetchFn = (async () => new Response(JSON.stringify({ runId: "run-1", ideaId: "shiftplate" }), { status: 202 })) as unknown as typeof fetch;
    const { app: server, relay } = createServer({ repo, engine: fakeEngine, internalToken: TOKEN, fetch: fetchFn, port: 4500 });
    const hdr = { ...H, host: "127.0.0.1:4500" };
    try {
      const events = [
        { runId: "run-1", seq: 0, ts: TS, type: "run.started", mode: "pipeline", agents: ["compliance"] },
        { runId: "run-1", seq: 1, ts: TS, type: "run.done", tokensIn: 1, tokensOut: 1, costUsd: 0, questions: [proposed("Early question?")] },
      ];
      expect((await server.request("/internal/events", { method: "POST", headers: hdr, body: JSON.stringify({ events }) })).status).toBe(200);
      expect(repo.qa.listQuestions("shiftplate")).toEqual([]);
      await seedReadyIdea(repo, "shiftplate");
      const start = await server.request("/v1/runs", { method: "POST", headers: hdr, body: JSON.stringify({ ideaId: "shiftplate" }) });
      expect(start.status).toBe(202);
      expect(repo.qa.listQuestions("shiftplate").map((q) => q.question)).toEqual(["Early question?"]);
    } finally {
      relay.close();
      repo.close();
    }
  });

  it("persists run.done questions and serves them through /v1", async () => {
    const repo = new SqliteRepo(":memory:");
    const evalReply = { verdict: verdictOf("rejected") };
    const fetchFn = (async () => new Response(JSON.stringify(evalReply), { status: 200 })) as unknown as typeof fetch;
    const { app: server, relay } = createServer({ repo, engine: fakeEngine, internalToken: TOKEN, fetch: fetchFn, port: 4500, api: { newId: () => "shiftplate" } });
    const hdr = { ...H, host: "127.0.0.1:4500" };
    try {
      await server.request("/v1/ideas", { method: "POST", headers: hdr, body: JSON.stringify({ raw: "Hospital canteen surplus for night-shift staff" }) });
      await server.request("/v1/reports/shiftplate/versions", { method: "POST", headers: hdr, body: JSON.stringify(report1) });
      repo.putRun({ id: "run-1", ideaId: "shiftplate", userId: "local", state: "queued", status: {}, createdAt: TS, updatedAt: TS });
      const events = [
        { runId: "run-1", seq: 0, ts: TS, type: "run.started", mode: "pipeline", agents: ["compliance"] },
        { runId: "run-1", seq: 1, ts: TS, type: "run.done", tokensIn: 1, tokensOut: 1, costUsd: 0, questions: [proposed("Who carries the liability?")] },
      ];
      const ing = await server.request("/internal/events", { method: "POST", headers: hdr, body: JSON.stringify({ events }) });
      expect(ing.status).toBe(200);
      const list = (await (await server.request("/v1/ideas/shiftplate/questions", { headers: hdr })).json()) as { questions: { id: string }[] };
      expect(list.questions).toHaveLength(1);
      const res = await server.request("/v1/ideas/shiftplate/answers", { method: "POST", headers: hdr, body: JSON.stringify({ questionId: list.questions[0]!.id, answer: "Not sure yet." }) });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { question: { status: string } }).question.status).toBe("rejected");
    } finally {
      relay.close();
      repo.close();
    }
  });
});
