import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import { schemas } from "../src/schemas.js";

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
for (const s of Object.values(schemas)) ajv.addSchema(s);

const check = (schema: { $id: string }, def: string, v: unknown) => {
  const fn = ajv.getSchema(`${schema.$id}#/$defs/${def}`);
  if (!fn) throw new Error(`no def ${def}`);
  return fn(v);
};
const NOW = "2026-01-01T00:00:00.000Z";
const rubric = ["a?", "b?", "c?", "d?"];
const question = {
  id: "q-1", ideaId: "demo-idea", by: "cfo", dimension: "unit economics", question: "What is CAC?",
  why: "Unverified", rubric, status: "open", createdAt: NOW,
};
const verdict = {
  questionId: "q-1",
  checks: rubric.map((c) => ({ check: c, passed: true, note: "ok" })),
  verdict: "accepted", summary: "Good", patchVersion: 2,
};

describe("qa schema", () => {
  it("accepts a question with an answered verdict", () => {
    const q = { ...question, status: "accepted", answer: { answer: "About 40", answeredAt: NOW, verdict } };
    expect(check(schemas.qa, "Question", q)).toBe(true);
    expect(check(schemas.qa, "QuestionList", { ideaId: "demo-idea", questions: [q] })).toBe(true);
    expect(check(schemas.qa, "AnswerRequest", { questionId: "q-1", answer: "x" })).toBe(true);
    expect(check(schemas.qa, "ProposedQuestion", { by: "cfo", dimension: "d", question: "q", why: "w", rubric })).toBe(true);
  });
  it("rejects a 3-item rubric, empty answer, bad status", () => {
    expect(check(schemas.qa, "Question", { ...question, rubric: rubric.slice(0, 3) })).toBe(false);
    expect(check(schemas.qa, "AnswerRequest", { questionId: "q-1", answer: "" })).toBe(false);
    expect(check(schemas.qa, "Question", { ...question, status: "done" })).toBe(false);
    expect(check(schemas.qa, "AnswerVerdict", { ...verdict, checks: verdict.checks.slice(0, 3) })).toBe(false);
  });
  it("evaluate request/response validate against report and patch schemas", () => {
    const patch = {
      ideaId: "demo-idea", baseVersion: 1, author: { kind: "persona", id: "cfo" }, reason: "founder answer",
      ops: [{ op: "setAssumption", assumptionId: "A1", status: "pass" }],
    };
    expect(check(schemas.qa, "EvaluateAnswerResponse", { verdict, patch })).toBe(true);
    expect(check(schemas.qa, "EvaluateAnswerResponse", { verdict, patch: { ideaId: "x" } })).toBe(false);
    expect(check(schemas.qa, "EvaluateAnswerRequest", { ideaId: "demo-idea", question, answer: "a", report: {} })).toBe(false);
  });
  it("run.done event carries proposed questions", () => {
    const base = { runId: "r1", seq: 3, ts: NOW, type: "run.done", tokensIn: 1, tokensOut: 2, costUsd: 0 };
    const validate = ajv.getSchema(schemas.events.$id)!;
    const q = { by: "cfo", dimension: "d", question: "q", why: "w", rubric };
    expect(validate({ ...base, questions: [q] })).toBe(true);
    expect(validate({ ...base, questions: [{ ...q, rubric: ["a"] }] })).toBe(false);
  });
});

describe("chat schema", () => {
  it("accepts a turn request, message and session", () => {
    expect(check(schemas.chat, "ChatTurnRequest", { mode: "multi", personaIds: ["cfo", "tech"], message: "hi" })).toBe(true);
    const msg = {
      id: "m1", sessionId: "s1", role: "navigator", mode: "nav", content: "ok", createdAt: NOW,
      actions: [{ step: 0, kind: "click", anchor: "tab:qa", label: "open Q&A" }],
    };
    expect(check(schemas.chat, "ChatMessage", msg)).toBe(true);
    expect(check(schemas.chat, "ChatSession", { id: "s1", createdAt: NOW, messages: [msg] })).toBe(true);
    expect(check(schemas.chat, "ChatTurnAccepted", { sessionId: "s1", turnId: "t1" })).toBe(true);
  });
  it("rejects unknown mode, empty message, bad action anchor, unknown persona", () => {
    expect(check(schemas.chat, "ChatTurnRequest", { mode: "computer", message: "hi" })).toBe(false);
    expect(check(schemas.chat, "ChatTurnRequest", { mode: "chat", message: "" })).toBe(false);
    expect(check(schemas.chat, "ChatTurnRequest", { mode: "chat", message: "x", personaIds: ["nobody"] })).toBe(false);
    const bad = { id: "m1", sessionId: "s1", role: "user", mode: "nav", content: "", createdAt: NOW,
      actions: [{ step: 0, kind: "click", anchor: "div.foo", label: "x" }] };
    expect(check(schemas.chat, "ChatMessage", bad)).toBe(false);
  });
});

describe("stages schema", () => {
  const plan = {
    ideaId: "demo-idea", version: 1,
    phases: [{ id: "p1", name: "MVP", goal: "ship", weeks: 6, deliverables: ["app"] }],
    stack: [{ layer: "db", choice: "SQLite", why: "local" }],
    staffing: [{ role: "engineer", count: 1, source: "founder" }],
    finance: { runwayMonths: 12 },
  };
  it("accepts stage state, prototype spec, build plan and launch bundle", () => {
    expect(check(schemas.stages, "StageChangeRequest", { to: "prototype" })).toBe(true);
    expect(check(schemas.stages, "StageState", { ideaId: "demo-idea", stage: "dd", gate: { passed: false, reasons: ["score low"], overall: 5, threshold: 6.5 } })).toBe(true);
    expect(check(schemas.stages, "PrototypeSpec", {
      ideaId: "demo-idea", version: 1, summary: "s",
      features: [{ id: "f1", title: "t", description: "d", priority: "must" }],
      screens: [{ id: "s1", name: "Home", purpose: "p", elements: ["button"] }],
    })).toBe(true);
    expect(check(schemas.stages, "BuildPlan", plan)).toBe(true);
    expect(check(schemas.stages, "LaunchBundle", { ideaId: "demo-idea", createdAt: NOW, format: "zip", files: [{ path: "docs/plan.md", bytes: 10 }] })).toBe(true);
  });
  it("rejects bad stage, weeks, staffing source and escaping paths", () => {
    expect(check(schemas.stages, "StageChangeRequest", { to: "retired" })).toBe(false);
    expect(check(schemas.stages, "BuildPlan", { ...plan, phases: [{ ...plan.phases[0], weeks: 53 }] })).toBe(false);
    expect(check(schemas.stages, "BuildPlan", { ...plan, staffing: [{ role: "x", count: 1, source: "magic" }] })).toBe(false);
    const bundle = (path: string) => ({ ideaId: "demo-idea", createdAt: NOW, format: "zip", files: [{ path, bytes: 1 }] });
    for (const p of ["../etc/x", "a/../b", "/abs/path"]) expect(check(schemas.stages, "LaunchBundle", bundle(p))).toBe(false);
  });
});

describe("privacy", () => {
  const BANNED = /nationality|\bage\b|health|religion|family|appearance|ethnic|gender/i;
  it("no identity attribute names in new schemas", () => {
    for (const s of [schemas.qa, schemas.chat, schemas.stages]) {
      const props: string[] = [];
      JSON.stringify(s, (k, v) => { if (k === "properties" && v && typeof v === "object") props.push(...Object.keys(v)); return v; });
      expect(props.filter((p) => BANNED.test(p))).toEqual([]);
    }
  });
});

describe("ideas schema", () => {
  const digest = { title: "Cargo-bike rental for city couriers", summary: "Pay-per-hour cargo bikes for independent couriers in mid-sized cities." };
  it("accepts valid digest request, digest and update", () => {
    expect(check(schemas.ideas, "IdeaDigestRequest", { raw: "rent cargo bikse to city courirs by the hour" })).toBe(true);
    expect(check(schemas.ideas, "IdeaDigest", digest)).toBe(true);
    expect(check(schemas.ideas, "IdeaUpdate", { title: "New name" })).toBe(true);
    expect(check(schemas.ideas, "IdeaUpdate", { summary: digest.summary })).toBe(true);
  });
  it("round-trips through JSON", () => {
    expect(check(schemas.ideas, "IdeaDigest", JSON.parse(JSON.stringify(digest)))).toBe(true);
  });
  it("rejects too-long title, short raw, extra properties, empty update", () => {
    expect(check(schemas.ideas, "IdeaDigest", { ...digest, title: "x".repeat(81) })).toBe(false);
    expect(check(schemas.ideas, "IdeaDigest", { ...digest, summary: "x".repeat(281) })).toBe(false);
    expect(check(schemas.ideas, "IdeaDigest", { title: "ab", summary: digest.summary })).toBe(false);
    expect(check(schemas.ideas, "IdeaDigest", { title: digest.title })).toBe(false);
    expect(check(schemas.ideas, "IdeaDigest", { ...digest, extra: 1 })).toBe(false);
    expect(check(schemas.ideas, "IdeaDigestRequest", { raw: "short" })).toBe(false);
    expect(check(schemas.ideas, "IdeaDigestRequest", { raw: "x".repeat(4001) })).toBe(false);
    expect(check(schemas.ideas, "IdeaDigestRequest", { raw: "long enough text", extra: 1 })).toBe(false);
    expect(check(schemas.ideas, "IdeaUpdate", {})).toBe(false);
    expect(check(schemas.ideas, "IdeaUpdate", { title: "x".repeat(81) })).toBe(false);
    expect(check(schemas.ideas, "IdeaUpdate", { title: "Fine", extra: 1 })).toBe(false);
  });
});

describe("ideas intake schema", () => {
  const q = (kind: string, extra: object = {}) => ({
    id: "q1", field: "customer", text: "Who rents the bikes?", kind, options: [], allowOther: true, ...extra,
  });
  const opt = { value: "couriers", label: "Couriers", description: "Independent delivery riders" };
  it("accepts a brief with an unknown field and rejects bad ones", () => {
    const brief = { problem: "Couriers cannot afford cargo bikes", payer: "unknown" };
    expect(check(schemas.ideas, "IdeaBrief", brief)).toBe(true);
    expect(check(schemas.ideas, "IdeaBrief", { ...brief, age: "30" })).toBe(false);
    expect(check(schemas.ideas, "IdeaBrief", { problem: "" })).toBe(false);
  });
  it("accepts a question of each kind", () => {
    expect(check(schemas.ideas, "IntakeQuestion", q("single", { options: [opt], why: "Sets the segment" }))).toBe(true);
    expect(check(schemas.ideas, "IntakeQuestion", q("multi", { options: [opt, { ...opt, value: "shops" }] }))).toBe(true);
    expect(check(schemas.ideas, "IntakeQuestion", q("text"))).toBe(true);
    expect(check(schemas.ideas, "IntakeQuestion", q("country", { field: "market" }))).toBe(true);
    expect(check(schemas.ideas, "IntakeQuestion", q("other"))).toBe(false);
    expect(check(schemas.ideas, "IntakeQuestion", q("single", { id: "x1" }))).toBe(false);
  });
  it("requires selected or text in an answer", () => {
    expect(check(schemas.ideas, "IntakeAnswer", { questionId: "q1" })).toBe(false);
    expect(check(schemas.ideas, "IntakeAnswer", { questionId: "q1", selected: ["couriers"] })).toBe(true);
    expect(check(schemas.ideas, "IntakeAnswer", { questionId: "q1", text: "Bike shops" })).toBe(true);
    expect(check(schemas.ideas, "IntakeAnswer", { questionId: "q1", selected: ["a", "a"] })).toBe(false);
  });
  it("turn request/response and state validate", () => {
    const raw = "Cargo-bike rental for city couriers";
    expect(check(schemas.ideas, "IntakeTurnRequest", { raw, scenario: {}, brief: {}, exchanges: [] })).toBe(true);
    const res = { status: "ask", questions: [q("text")], brief: {}, scenario: { market: "PL" }, missing: ["customer"] };
    expect(check(schemas.ideas, "IntakeTurnResponse", res)).toBe(true);
    expect(check(schemas.ideas, "IntakeTurnResponse", { ...res, missing: ["customer", "customer"] })).toBe(false);
    expect(check(schemas.ideas, "IntakeAnswerRequest", {})).toBe(true);
    const state = { ideaId: "cargo-bikes", status: "none", brief: {}, scenario: {}, missing: [], exchanges: [], asked: 0, maxQuestions: 8 };
    expect(check(schemas.ideas, "IntakeState", state)).toBe(true);
    expect(check(schemas.ideas, "IntakeState", { ...state, status: "done" })).toBe(false);
  });
  it("IdeaCreate needs raw or copyOf; Idea validates", () => {
    expect(check(schemas.ideas, "IdeaCreate", {})).toBe(false);
    expect(check(schemas.ideas, "IdeaCreate", { raw: "Cargo-bike rental for city couriers" })).toBe(true);
    expect(check(schemas.ideas, "IdeaCreate", { copyOf: "cargo-bikes" })).toBe(true);
    const idea = { id: "cargo-bikes", userId: "u1", raw: "Cargo-bike rental", stage: "dd", currentVersion: 0, createdAt: NOW, intakeStatus: "ready", brief: { problem: "unknown" } };
    expect(check(schemas.ideas, "Idea", idea)).toBe(true);
    expect(check(schemas.ideas, "Idea", { ...idea, stage: "x" })).toBe(false);
    expect(check(schemas.ideas, "IdeaUpdate", { scenario: { funding: "angel" } })).toBe(true);
    expect(check(schemas.ideas, "IdeaUpdate", {})).toBe(false);
  });
  it("RunCreateRequest is strict; RunStartRequest takes an optional brief", () => {
    expect(check(schemas.runs, "RunCreateRequest", { ideaId: "cargo-bikes" })).toBe(true);
    expect(check(schemas.runs, "RunCreateRequest", { ideaId: "cargo-bikes", raw: "Cargo-bike rental for city couriers" })).toBe(false);
    const start = { ideaId: "cargo-bikes", raw: "Cargo-bike rental for city couriers", scenario: { market: "PL", funding: "angel" } };
    expect(check(schemas.runs, "RunStartRequest", start)).toBe(true);
    expect(check(schemas.runs, "RunStartRequest", { ...start, brief: { problem: "unknown" } })).toBe(true);
    expect(check(schemas.runs, "RunStartRequest", { ...start, brief: { nope: "x" } })).toBe(false);
  });
});
