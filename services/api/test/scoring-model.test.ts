import { beforeEach, describe, expect, it } from "vitest";
import { assess } from "@mye/engine";
import type { Publisher } from "@mye/events";
import type { Assessment, AnswerVerdict, EvaluateAnswerResponse, Report, RunEvent, VersionSummary } from "@mye/contracts";
import { createApp } from "../src/app.js";
import type { AnswerEvaluator } from "../src/answers.js";
import { defaultEngine } from "../src/engine.js";
import { InMemoryQaRepo } from "../src/qa-repo.js";
import { InMemoryRepo } from "../src/repo.js";
import { SqliteRepo } from "../src/repo-sqlite.js";
import { MIGRATIONS } from "../src/db/migrations.js";
import { report1 } from "./fixtures.js";
import { H, personaPatches, skeleton, type Scored } from "./scoring-fixtures.js";

const TOKEN = "fake-token-0000000000000000000000000000";
const all = (score: number, evidence: Scored["evidence"]): Record<string, Scored> =>
  Object.fromEntries(["market", "problem", "customer", "competition", "regulatory", "feasibility", "gtm", "economics", "founder"].map((k) => [k, { score, evidence }]));

let repo: InMemoryRepo;
let qa: InMemoryQaRepo;
let app: ReturnType<typeof createApp>;
let published: RunEvent[];
const call = (path: string, init: RequestInit = {}) => app.request(`/v1${path}`, { headers: H, ...init });
const post = (path: string, body: unknown) => call(path, { method: "POST", body: JSON.stringify(body) });
const json = async <T>(r: Response) => (await r.json()) as T;

async function newIdea(id = "cargobike", funding: "bootstrapped" | "angel" | "vc" | "grant" = "bootstrapped") {
  expect((await post("/ideas", { raw: "Cargo bike rental for small city shops", id })).status).toBe(201);
  expect((await post(`/reports/${id}/versions`, skeleton(id, funding))).status).toBe(201);
}
/** Applies every persona's scoring patch in order; returns the status of each. */
async function score(id: string, spec: Record<string, Scored>): Promise<number[]> {
  const statuses: number[] = [];
  for (const p of personaPatches(id, spec)) {
    const idea = await json<{ currentVersion: number }>(await call(`/ideas/${id}`));
    statuses.push((await post(`/reports/${id}/patches`, { ...p, baseVersion: idea.currentVersion })).status);
  }
  return statuses;
}
const latest = async (id = "cargobike") => json<{ report: Report; summary: VersionSummary }>(await call(`/reports/${id}/versions/latest`));

beforeEach(() => {
  published = [];
  repo = new InMemoryRepo();
  qa = new InMemoryQaRepo();
  const events: Publisher = { publish: async (_r, evs) => void published.push(...evs) };
  app = createApp({ repo, engine: defaultEngine(), events, qa, internalToken: TOKEN, newId: () => "cargobike" });
});

describe("new reports use the scoring model 2", () => {
  it("stamps scoringModel 2 and every dimension unassessed on version 1, and stores the assessment", async () => {
    await newIdea();
    const v = await latest();
    expect(v.report.scoringModel).toBe(2);
    expect(v.report.dimensions.every((d) => d.assessed === false)).toBe(true);
    expect(v.summary).toMatchObject({ version: 1, verdict: "incomplete", confidence: "low", overall: 0 });
    expect(v.summary.assessment).toMatchObject({ model: 2, lens: "bootstrapped", assessed: 0, total: 9 });
  });

  it("overrides a scoringModel the pipeline sent", async () => {
    await post("/ideas", { raw: "Cargo bike rental for small city shops", id: "cargobike" });
    const res = await post("/reports/cargobike/versions", { ...skeleton("cargobike"), scoringModel: 2 });
    expect(res.status).toBe(201);
    expect(await json(res)).toMatchObject({ version: 1, verdict: "incomplete", confidence: "low" });
  });

  it("rejects an initial report whose findings carry answer", async () => {
    await post("/ideas", { raw: "Cargo bike rental for small city shops", id: "cargobike" });
    const bad = { ...skeleton("cargobike"), findings: [{ id: "f-x", persona: "intake", text: "x claim", grounding: { kind: "estimate", method: "guess" }, answer: { questionId: "q-1", verdict: "accepted" } }] };
    expect((await post("/reports/cargobike/versions", bad)).status).toBe(422);
  });

  it("stores summary = {overall, verdict, confidence, assessment} on every patch and it equals the engine's assessment", async () => {
    await newIdea();
    expect(await score("cargobike", all(8, "cited"))).toEqual([201, 201, 201, 201, 201, 201, 201, 201]);
    const v = await latest();
    expect(v.report.version).toBe(9);
    const direct = assess(v.report);
    expect(v.summary.assessment).toEqual(direct);
    expect(v.summary).toMatchObject({ overall: direct.overall, verdict: "go", confidence: direct.confidence });
    expect(direct.verdict).toBe("go");
  });

  it("go for a well-scored, evidenced idea; the report shows weights by lens", async () => {
    await newIdea();
    await score("cargobike", all(8, "cited"));
    const a = (await latest()).summary.assessment!;
    expect(a.overall).toBe(8);
    expect(a.dimensions.find((d) => d.key === "economics")!.weightShare).toBeCloseTo(3 / 18, 6);
  });
});

describe("patch rules over HTTP", () => {
  beforeEach(() => newIdea());
  const patchOf = (ops: unknown[], extra: object = {}) => ({ ideaId: "cargobike", baseVersion: 1, author: { kind: "persona", id: "compliance", runId: "run-1" }, reason: "test", ops, ...extra });
  const finding = { op: "addFinding", finding: { id: "f-compliance-a", persona: "compliance", dimension: "regulatory", text: "Cycle lanes need no permit.", grounding: { kind: "estimate", method: "Read the city bylaw summary" } } };

  it("rejects a persona score without a rationale, with the engine's code", async () => {
    const res = await post("/reports/cargobike/patches", patchOf([finding, { op: "setScore", dimension: "regulatory", score: 6, evidenceIds: ["f-compliance-a"] }]));
    expect(res.status).toBe(422);
    const body = await json<{ code: string; error: string; violations: string[] }>(res);
    expect(body.code).toBe("invalid");
    expect(body.error).toMatch(/rationale/);
    expect(body.violations[0]).toMatch(/^invalid: /);
  });

  it("rejects a persona score without evidence with the engine's code", async () => {
    const res = await post("/reports/cargobike/patches", patchOf([{ op: "setScore", dimension: "regulatory", score: 6, rationale: "Bylaw is permissive for cargo bikes." }]));
    expect(res.status).toBe(422);
    expect((await json<{ code: string }>(res)).code).toBe("ungrounded");
  });

  it("passes unknown_target, ungrounded and out_of_bounds through unchanged", async () => {
    const unknown = await post("/reports/cargobike/patches", patchOf([{ op: "setScore", dimension: "regulatory", score: 6, rationale: "Bylaw is permissive for cargo bikes.", evidenceIds: ["f-nope"] }]));
    expect((await json<{ code: string }>(unknown)).code).toBe("unknown_target");
    const frac = await post("/reports/cargobike/patches", patchOf([finding, { op: "setScore", dimension: "regulatory", score: 6.5, rationale: "Bylaw is permissive for cargo bikes.", evidenceIds: ["f-compliance-a"] }]));
    expect(frac.status).toBe(422);
    expect((await json<{ code: string }>(frac)).code).toBe("out_of_bounds");
  });

  it("rejects a patch carrying finding.answer (422), whoever the author is, and applies nothing", async () => {
    const stamped = { op: "addFinding", finding: { ...finding.finding, answer: { questionId: "q-1", verdict: "accepted" } } };
    for (const author of [{ kind: "persona", id: "compliance", runId: "run-1" }, { kind: "system", id: "pipeline" }, { kind: "founder", id: "founder" }]) {
      const res = await post("/reports/cargobike/patches", patchOf([stamped], { author }));
      expect(res.status).toBe(422);
      expect((await json<{ violations: string[] }>(res)).violations[0]).toMatch(/finding\.answer/);
    }
    expect((await latest()).report.version).toBe(1);
  });
});

describe("events", () => {
  it("report.version.created carries verdictBefore, verdictAfter and confidenceAfter", async () => {
    await newIdea();
    await score("cargobike", all(8, "cited"));
    const evs = published.filter((e) => e.type === "report.version.created");
    expect(evs).toHaveLength(8);
    const last = evs.at(-1) as Extract<RunEvent, { type: "report.version.created" }>;
    expect(last).toMatchObject({ version: 9, verdictBefore: "go", verdictAfter: "go", confidenceAfter: "medium" });
    // the verdict walks incomplete, conditional (a core dimension is unassessed), go
    expect(evs.map((e) => (e as { verdictAfter?: string }).verdictAfter)).toEqual(["incomplete", "incomplete", "incomplete", "incomplete", "incomplete", "conditional", "go", "go"]);
    expect(evs.map((e) => (e as { verdictBefore?: string }).verdictBefore)).toEqual(["incomplete", "incomplete", "incomplete", "incomplete", "incomplete", "incomplete", "conditional", "go"]);
    const first = evs[0] as Extract<RunEvent, { type: "report.version.created" }>;
    expect(first).toMatchObject({ verdictBefore: "incomplete", verdictAfter: "incomplete" });
    expect(first.confidenceAfter).toBeDefined();
  });
});

describe("stage gate reasons by verdict", () => {
  const gate = async () => json<{ error: string; violations: string[]; verdict: string; reason: string }>(await post("/ideas/cargobike/stage", { to: "prototype" }));
  beforeEach(() => newIdea());

  it("incomplete: unchanged wording", async () => {
    const b = await gate();
    expect(b).toMatchObject({ verdict: "incomplete", reason: "incomplete", error: "Report incomplete: 0 of 9 dimensions assessed. Re-run due diligence." });
  });

  it("needs-evidence lists the dimensions that lack evidence", async () => {
    await score("cargobike", all(7, "estimate"));
    const b = await gate();
    expect(b.verdict).toBe("needs-evidence");
    expect(b.reason).toBe("needs evidence");
    expect(b.error).toMatch(/^Evidence is too thin for a decision: /);
    for (const label of ["Market size", "Problem severity", "Customer pull", "Founder fit"]) expect(b.error).toContain(label);
  });

  it("no-go by a dealbreaker names the dimension", async () => {
    await score("cargobike", { ...all(8, "cited"), customer: { score: 2, evidence: "cited" } });
    const b = await gate();
    expect(b.verdict).toBe("no-go");
    expect(b.violations).toEqual(["Customer pull scored 2 with medium confidence: blocks Go"]);
  });

  it("conditional lists its reasons", async () => {
    // overall below the gate but not far below, evidence medium everywhere
    await score("cargobike", all(6, "cited"));
    const b = await gate();
    expect(b.verdict).toBe("conditional");
    expect(b.violations).toEqual(["overall 6 is below the gate 6.5"]);
  });

  it("conditional because a core dimension has thin evidence", async () => {
    await score("cargobike", { ...all(8, "cited"), regulatory: { score: 8, evidence: "estimate" } });
    const b = await gate();
    expect(b.verdict).toBe("conditional");
    expect(b.violations).toEqual(["Regulatory risk is a core dimension and its evidence is thin"]);
  });

  it("only go opens the gate (the next gate is then the saved prototype)", async () => {
    await score("cargobike", all(8, "cited"));
    const res = await post("/ideas/cargobike/stage", { to: "prototype" });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ stage: "prototype", gate: { verdict: "go", passed: false, reasons: ["no saved prototype spec"] } });
  });
});

describe("version reads", () => {
  it("the list route has verdict and confidence but no assessment; the single route has all of it", async () => {
    await newIdea();
    await score("cargobike", all(8, "cited"));
    const list = await json<VersionSummary[]>(await call("/reports/cargobike/versions"));
    expect(list).toHaveLength(9);
    expect(list.every((s) => s.verdict !== undefined && s.confidence !== undefined && !("assessment" in s))).toBe(true);
    const one = await json<{ summary: VersionSummary }>(await call("/reports/cargobike/versions/9"));
    expect(one.summary.assessment).toBeDefined();
    expect(one.summary.assessment).toEqual((await latest()).summary.assessment);
  });

  it("versions stored without an assessment (before this change) get one on read, equal to what the engine says, not backfilled", async () => {
    await post("/ideas", { raw: "Hospital canteen surplus for night-shift staff", id: "shiftplate" });
    await repo.appendVersion("u1", "shiftplate", { report: { ...report1, version: 1 }, summary: { version: 1, author: "system:pipeline", reason: "Initial report", overall: 6.03, createdAt: report1.createdAt } });
    const one = await json<{ summary: VersionSummary }>(await call("/reports/shiftplate/versions/1"));
    const direct: Assessment = assess({ ...report1, version: 1 });
    expect(one.summary.assessment).toEqual(direct);
    expect(one.summary).toMatchObject({ overall: 6.03, verdict: direct.verdict, confidence: direct.confidence });
    const list = await json<VersionSummary[]>(await call("/reports/shiftplate/versions"));
    expect(list[0]).toMatchObject({ verdict: direct.verdict, confidence: direct.confidence });
    expect(list[0]).not.toHaveProperty("assessment");
    // stored row untouched
    expect((await repo.getVersion("shiftplate", 1))!.summary).not.toHaveProperty("assessment");
  });

  it("a legacy report is never changed: no scoringModel, same overall and verdict, legacy gate wording", async () => {
    await post("/ideas", { raw: "Hospital canteen surplus for night-shift staff", id: "shiftplate" });
    await repo.appendVersion("u1", "shiftplate", { report: { ...report1, version: 1, dimensions: report1.dimensions.map((d) => ({ ...d, assessed: true })) }, summary: { version: 1, author: "system:pipeline", reason: "Initial report", overall: 6, createdAt: report1.createdAt } });
    const v = await json<{ report: Report; summary: VersionSummary }>(await call("/reports/shiftplate/versions/latest"));
    expect(v.report.scoringModel).toBeUndefined();
    expect(v.summary.assessment).toMatchObject({ model: 1, verdict: "conditional", dealbreakers: [] });
    // legacy adjustScore (evidence text) still works and stays model 1
    const res = await post("/reports/shiftplate/patches", { ideaId: "shiftplate", baseVersion: 1, author: { kind: "persona", id: "compliance", runId: "r" }, reason: "legacy patch", ops: [{ op: "adjustScore", dimension: "regulatory", delta: 0.5, evidence: "terms drafted" }] });
    expect(res.status).toBe(201);
    const v2 = await json<{ report: Report; summary: VersionSummary }>(await call("/reports/shiftplate/versions/latest"));
    expect(v2.report.scoringModel).toBeUndefined();
    expect(v2.summary.assessment!.model).toBe(1);
    const gate = await json<{ error: string }>(await post("/ideas/shiftplate/stage", { to: "prototype" }));
    expect(gate.error).toMatch(/^overall 6\.\d+ is below the gate 6\.5$/);
  });
});

describe("founder answers", () => {
  const evaluatorFor = (verdict: AnswerVerdict["verdict"]): AnswerEvaluator => ({
    async evaluate(r) {
      return {
        verdict: { questionId: r.question.id, verdict, summary: "ok", checks: ["a", "b", "c", "d"].map((check) => ({ check, passed: true, note: "ok" })) as AnswerVerdict["checks"] },
        patch: {
          ideaId: "cargobike",
          baseVersion: 1,
          author: { kind: "persona" as const, id: "compliance" },
          reason: "Founder answer",
          // the evaluator tries to forge an answer stamp and omits the dimension
          ops: [{ op: "addFinding" as const, finding: { id: "f-x", persona: "compliance" as const, text: "Founder: the city confirmed no permit is needed.", grounding: { kind: "estimate" as const, method: "founder answer" }, answer: { questionId: "q-forged", verdict: "accepted" as const } } }],
        },
      };
    },
  });
  const setup = async (verdict: AnswerVerdict["verdict"]) => {
    qa = new InMemoryQaRepo();
    app = createApp({ repo, engine: defaultEngine(), qa, answers: evaluatorFor(verdict), internalToken: TOKEN, newId: () => "cargobike" });
    await newIdea();
    // regulatory scored on estimate-only evidence: low confidence
    await score("cargobike", { regulatory: { score: 7, evidence: "estimate" } });
    qa.addQuestions("cargobike", [{ by: "compliance", dimension: "Does the city require a permit?", question: "Does the city require a permit for cargo bikes?", why: "Regulatory evidence", rubric: ["a", "b", "c", "d"] }], "2026-12-22T00:00:00.000Z", () => "q-1");
  };
  const regulatoryConfidence = async () => (await latest()).summary.assessment!.dimensions.find((d) => d.key === "regulatory")!.confidence;

  it("an accepted answer's finding carries answer, takes the question's dimension and raises confidence", async () => {
    await setup("accepted");
    expect(await regulatoryConfidence()).toBe("low");
    const res = await post("/ideas/cargobike/answers", { questionId: "q-1", answer: "The city confirmed in writing that no permit is needed." });
    expect(res.status).toBe(200);
    const body = await json<{ version: number; question: { dimensionKey?: string } }>(res);
    expect(body.question.dimensionKey).toBe("regulatory");
    const v = await latest();
    const f = v.report.findings.find((x) => x.founderInput)!;
    expect(f.answer).toEqual({ questionId: "q-1", verdict: "accepted" });
    expect(f.dimension).toBe("regulatory");
    // the dimension's score names its own evidence, the answer adds an accepted answer: low becomes medium
    expect(await regulatoryConfidence()).toBe("medium");
    expect(v.summary.assessment!.dimensions.find((d) => d.key === "regulatory")!.evidence.acceptedAnswers).toBe(1);
  });

  it("a partial answer's finding is stamped partial and raises nothing", async () => {
    await setup("partial");
    await post("/ideas/cargobike/answers", { questionId: "q-1", answer: "Probably no permit is needed, not checked." });
    const f = (await latest()).report.findings.find((x) => x.founderInput)!;
    expect(f.answer).toEqual({ questionId: "q-1", verdict: "partial" });
    expect(await regulatoryConfidence()).toBe("low");
  });

  it("questions list dimensionKey with the owner fallback; several owned dimensions give none", async () => {
    await setup("accepted");
    qa.addQuestions("cargobike", [{ by: "customer", dimension: "Who buys?", question: "Who buys the rental?", why: "x", rubric: ["a", "b", "c", "d"] }], "2026-12-22T00:00:00.000Z", () => "q-2");
    qa.addQuestions("cargobike", [{ by: "tech", dimension: "Bike supply", dimensionKey: "feasibility", question: "Where do the bikes come from?", why: "x", rubric: ["a", "b", "c", "d"] }], "2026-12-22T00:00:00.000Z", () => "q-3");
    const list = await json<{ questions: { id: string; dimensionKey?: string }[] }>(await call("/ideas/cargobike/questions"));
    expect(list.questions.map((q) => [q.id, q.dimensionKey])).toEqual([["q-1", "regulatory"], ["q-2", undefined], ["q-3", "feasibility"]]);
  });
});

describe("questions store dimensionKey (SQLite, migration 8)", () => {
  it("round-trips dimensionKey and leaves old rows without one", () => {
    const q = new SqliteRepo(":memory:").qa;
    q.addQuestions("cargobike", [{ by: "tech", dimension: "Bikes", dimensionKey: "feasibility", question: "Where do bikes come from?", why: "x", rubric: ["a", "b", "c", "d"] }, { by: "cfo", dimension: "Price", question: "What is the day rate?", why: "x", rubric: ["a", "b", "c", "d"] }], "2026-12-22T00:00:00.000Z", (() => { let i = 0; return () => `q-${++i}`; })());
    expect(q.listQuestions("cargobike").map((x) => x.dimensionKey)).toEqual(["feasibility", undefined]);
    expect(MIGRATIONS.length).toBeGreaterThanOrEqual(8);
  });
});
