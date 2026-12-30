import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import { schemas } from "../src/schemas.js";

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
for (const s of Object.values(schemas)) ajv.addSchema(s);

const root = (schema: { $id: string }, v: unknown) => {
  const fn = ajv.getSchema(schema.$id);
  if (!fn) throw new Error(`no schema ${schema.$id}`);
  return fn(v);
};
const def = (schema: { $id: string }, name: string, v: unknown) => {
  const fn = ajv.getSchema(`${schema.$id}#/$defs/${name}`);
  if (!fn) throw new Error(`no def ${name}`);
  return fn(v);
};
const NOW = "2026-01-01T00:00:00.000Z";

// A report exactly as stored before the scoring model: none of the new fields.
const oldReport = {
  ideaId: "cargo-bike-rental", version: 3,
  scenario: { market: "NL", funding: "bootstrapped" },
  thesis: "Rent cargo bikes to families for weekend errands.",
  dimensions: [
    { key: "market", label: "Market size", weight: 1, score: 5, owner: "market" },
    { key: "economics", label: "Unit economics", weight: 1.25, score: 6.5, manual: true, owner: "cfo", assessed: true },
  ],
  findings: [{ id: "finding:market:0", persona: "market", text: "About 40 rental shops operate in the region.",
    dimension: "market", grounding: { kind: "cited", sourceIds: [1] } }],
  assumptions: [{ id: "A1", text: "Renters accept a deposit", status: "open" }],
  sources: [{ id: 1, title: "Industry directory", publisher: "Dir", kind: "industry-data", url: "https://example.org/d" }],
  gate: 6.5, createdAt: NOW,
};

describe("backward compatibility: documents stored before the scoring model", () => {
  it("accepts a report with no new fields", () => {
    expect(root(schemas.report, oldReport)).toBe(true);
  });
  it("accepts old patches (adjustScore with evidence only, setScore without rationale)", () => {
    const patch = {
      ideaId: "cargo-bike-rental", baseVersion: 3, author: { kind: "persona", id: "cfo", runId: "r1" },
      reason: "Margin check",
      ops: [
        { op: "adjustScore", dimension: "economics", delta: -1, evidence: "Founder answer q3" },
        { op: "setScore", dimension: "market", score: 5.5 },
        { op: "setScore", dimension: "economics", score: 6, manual: true },
      ],
    };
    expect(root(schemas.patch, patch)).toBe(true);
  });
  it("accepts an old question, an old answered question and an old version summary", () => {
    const rubric = ["a?", "b?", "c?", "d?"];
    const q = { id: "q-1", ideaId: "cargo-bike-rental", by: "cfo", dimension: "unit economics", question: "CAC?",
      why: "Unverified", rubric, status: "open", createdAt: NOW };
    expect(def(schemas.qa, "Question", q)).toBe(true);
    expect(def(schemas.qa, "ProposedQuestion", { by: "cfo", dimension: "d", question: "q", why: "w", rubric })).toBe(true);
    expect(def(schemas.report, "VersionSummary",
      { version: 3, author: "founder:local", reason: "edit", overall: 6.3, createdAt: NOW })).toBe(true);
  });
  it("accepts old events: report.version.created without verdict fields, run.started pipeline", () => {
    const base = { runId: "r1", seq: 4, ts: NOW };
    expect(root(schemas.events, { ...base, type: "report.version.created", ideaId: "cargo-bike-rental", version: 2, overallAfter: 6.2 })).toBe(true);
    expect(root(schemas.events, { ...base, type: "run.started", mode: "pipeline", agents: ["market"] })).toBe(true);
  });
  it("still accepts the four legacy verdicts and the score.overall op", () => {
    for (const verdict of ["go", "conditional", "no-go", "incomplete"]) {
      expect(def(schemas.engine, "OverallOutput", { overall: 6, verdict, assessed: 7, total: 9 })).toBe(true);
    }
    expect(root(schemas.engine, { op: "score.overall", input: {} })).toBe(true);
  });
});

describe("patch: new score fields", () => {
  const author = { kind: "persona", id: "market" };
  const patch = (op: unknown) => ({ ideaId: "cargo-bike-rental", baseVersion: 1, author, reason: "score", ops: [op] });
  const full = { rationale: "Meets the Solid local band criteria.", evidenceIds: ["f-market-count"], wouldChange: "A dataset count" };

  it("accepts setScore and adjustScore with rationale, evidenceIds and wouldChange", () => {
    expect(root(schemas.patch, patch({ op: "setScore", dimension: "market", score: 6, ...full }))).toBe(true);
    expect(root(schemas.patch, patch({ op: "adjustScore", dimension: "market", delta: 1, ...full }))).toBe(true);
  });
  it("adjustScore no longer requires evidence", () => {
    expect(root(schemas.patch, patch({ op: "adjustScore", dimension: "market", delta: 1, evidenceIds: ["f1"] }))).toBe(true);
    expect(root(schemas.patch, patch({ op: "adjustScore", dimension: "market", delta: 1 }))).toBe(true);
  });
  // Finding.id is a plain string, so any finding that is valid today must stay citable by a score op.
  it.each([
    ["an id with a space", "f market count"],
    ["an id of 80 characters", "f".repeat(80)],
  ])("accepts %s in evidenceIds", (_n, id) => {
    expect(root(schemas.patch, patch({ op: "setScore", dimension: "market", score: 6, ...full, evidenceIds: [id] }))).toBe(true);
    expect(root(schemas.patch, patch({ op: "adjustScore", dimension: "market", delta: 1, ...full, evidenceIds: [id] }))).toBe(true);
    expect(root(schemas.report, { ...oldReport, scoringModel: 2, dimensions: [{ ...oldReport.dimensions[0], evidenceIds: [id] }] })).toBe(true);
  });
  it.each([
    ["rationale too short", { rationale: "ab" }],
    ["rationale too long", { rationale: "x".repeat(601) }],
    ["wouldChange too long", { wouldChange: "x".repeat(241) }],
    ["wouldChange too short", { wouldChange: "no" }],
    ["13 evidence ids", { evidenceIds: Array.from({ length: 13 }, (_, i) => `f${i}`) }],
    ["duplicate evidence ids", { evidenceIds: ["f1", "f1"] }],
    ["evidence id not a string", { evidenceIds: [1] }],
  ])("rejects %s", (_n, extra) => {
    expect(root(schemas.patch, patch({ op: "setScore", dimension: "market", score: 6, ...extra }))).toBe(false);
    expect(root(schemas.patch, patch({ op: "adjustScore", dimension: "market", delta: 1, ...extra }))).toBe(false);
  });
  it("keeps the delta bound and rejects unknown fields", () => {
    expect(root(schemas.patch, patch({ op: "adjustScore", dimension: "market", delta: 2.5 }))).toBe(false);
    expect(root(schemas.patch, patch({ op: "setScore", dimension: "market", score: 6, surprise: 1 }))).toBe(false);
  });
});

describe("report: new optional fields", () => {
  it("accepts scoringModel 2, dimension rationale fields and Finding.answer", () => {
    const r = {
      ...oldReport, scoringModel: 2,
      dimensions: [{ ...oldReport.dimensions[0], rationale: "Meets the band.", evidenceIds: ["finding:market:0"], wouldChange: "More counts" }],
      findings: [{ ...oldReport.findings[0], answer: { questionId: "q-1", verdict: "accepted" } },
        { ...oldReport.findings[0], id: "finding:market:1", answer: { questionId: "q-2", verdict: "partial" } }],
    };
    expect(root(schemas.report, r)).toBe(true);
  });
  it.each([
    ["scoringModel 1", { scoringModel: 1 }],
    ["scoringModel as string", { scoringModel: "2" }],
  ])("rejects %s", (_n, extra) => {
    expect(root(schemas.report, { ...oldReport, ...extra })).toBe(false);
  });
  it("rejects a rejected answer verdict, a bad question id and extra answer fields on a finding", () => {
    const f = oldReport.findings[0];
    expect(def(schemas.report, "Finding", { ...f, answer: { questionId: "q-1", verdict: "rejected" } })).toBe(false);
    expect(def(schemas.report, "Finding", { ...f, answer: { questionId: "bad id!", verdict: "accepted" } })).toBe(false);
    expect(def(schemas.report, "Finding", { ...f, answer: { questionId: "q-1", verdict: "accepted", x: 1 } })).toBe(false);
  });
  it("rejects over-long dimension rationale, wouldChange and 13 evidence ids", () => {
    const d = oldReport.dimensions[0];
    expect(def(schemas.report, "Dimension", { ...d, rationale: "x".repeat(601) })).toBe(false);
    expect(def(schemas.report, "Dimension", { ...d, wouldChange: "x".repeat(241) })).toBe(false);
    expect(def(schemas.report, "Dimension", { ...d, evidenceIds: Array.from({ length: 13 }, (_, i) => `f${i}`) })).toBe(false);
  });
});

const dimAssessment = {
  key: "market", assessed: true, score: 7, band: 4, weightPoints: 1, weightShare: 0.0556, core: false,
  confidence: "high", evidence: { citedSources: 3, graphFindings: 0, estimates: 1, acceptedAnswers: 0 },
};
const assessment = {
  model: 2, lens: "bootstrapped", gate: 6.5, overall: 7.7222, verdict: "go", confidence: "high",
  assessed: 9, total: 9, dimensions: [dimAssessment, {
    key: "regulatory", assessed: true, score: 7, band: 4, weightPoints: 1, weightShare: 0.0556, core: true, confidence: "medium",
    evidence: { citedSources: 1, graphFindings: 0, estimates: 0, acceptedAnswers: 0 },
    nextLevel: { level: "high", alternatives: [{ citedSources: 2 }, { citedSources: 1, acceptedAnswers: 1 }] },
  }],
  dealbreakers: [{ dimension: "customer", score: 3, confidence: "high" }],
  reasons: [{ code: "dealbreaker", dimension: "customer" }, { code: "below-gate" }],
  missingEvidence: ["market"],
};

describe("engine: score.assess", () => {
  it("lists the op and the five verdicts", () => {
    expect(root(schemas.engine, { op: "score.assess", input: {} })).toBe(true);
    for (const verdict of ["go", "conditional", "no-go", "needs-evidence", "incomplete"]) {
      expect(def(schemas.engine, "Verdict", verdict)).toBe(true);
    }
    expect(def(schemas.engine, "Verdict", "maybe")).toBe(false);
    expect(def(schemas.engine, "ConfidenceLevel", "medium")).toBe(true);
    expect(def(schemas.engine, "ConfidenceLevel", "none")).toBe(false);
    for (const lens of ["bootstrapped", "angel", "vc", "grant"]) expect(def(schemas.engine, "Lens", lens)).toBe(true);
  });
  it("AssessInput carries a full report", () => {
    expect(def(schemas.engine, "AssessInput", { report: oldReport })).toBe(true);
    expect(def(schemas.engine, "AssessInput", {})).toBe(false);
    expect(def(schemas.engine, "AssessInput", { report: { ...oldReport, scoringModel: 1 } })).toBe(false);
  });
  it("accepts an assessment and a version summary carrying it", () => {
    expect(def(schemas.engine, "Assessment", assessment)).toBe(true);
    const summary = { version: 4, author: "persona:market", reason: "score", overall: 7.7222, verdict: "go", confidence: "high", assessment, createdAt: NOW };
    expect(def(schemas.report, "VersionSummary", summary)).toBe(true);
    expect(def(schemas.report, "VersionSummary", { ...summary, verdict: "needs-evidence" })).toBe(true);
  });
  it("accepts a model-1 assessment with no band and no dealbreakers", () => {
    const d = { ...dimAssessment, band: undefined, assessed: false };
    delete (d as { band?: number }).band;
    expect(def(schemas.engine, "Assessment", { ...assessment, model: 1, dealbreakers: [], dimensions: [d] })).toBe(true);
  });
  it.each([
    ["model 3", { model: 3 }],
    ["missing missingEvidence", { missingEvidence: undefined }],
    ["unknown reason code", { reasons: [{ code: "vibes" }] }],
    ["unknown top-level field", { surprise: 1 }],
    ["bad lens", { lens: "seed" }],
  ])("rejects an assessment with %s", (_n, patch) => {
    const a = { ...assessment, ...patch };
    for (const k of Object.keys(a)) if ((a as Record<string, unknown>)[k] === undefined) delete (a as Record<string, unknown>)[k];
    expect(def(schemas.engine, "Assessment", a)).toBe(false);
  });
  it.each([
    ["band 6", { band: 6 }],
    ["band 0", { band: 0 }],
    ["empty nextLevel alternatives", { nextLevel: { level: "medium", alternatives: [] } }],
    ["nextLevel low", { nextLevel: { level: "low", alternatives: [{ citedSources: 1 }] } }],
    ["negative evidence count", { evidence: { citedSources: -1, graphFindings: 0, estimates: 0, acceptedAnswers: 0 } }],
    ["missing evidence counts", { evidence: { citedSources: 1 } }],
  ])("rejects a dimension assessment with %s", (_n, patch) => {
    expect(def(schemas.engine, "DimensionAssessment", { ...dimAssessment, ...patch })).toBe(false);
  });
});

describe("events", () => {
  const base = { runId: "r1", seq: 1, ts: NOW };
  it("accepts mode rescore and the new version.created fields", () => {
    expect(root(schemas.events, { ...base, type: "run.started", mode: "rescore", agents: ["market"] })).toBe(true);
    expect(root(schemas.events, { ...base, type: "report.version.created", ideaId: "cargo-bike-rental", version: 5,
      overallBefore: 6.4, overallAfter: 6.8, verdictBefore: "conditional", verdictAfter: "go", confidenceAfter: "medium" })).toBe(true);
  });
  it("rejects an unknown mode, verdict or confidence", () => {
    expect(root(schemas.events, { ...base, type: "run.started", mode: "other", agents: [] })).toBe(false);
    expect(root(schemas.events, { ...base, type: "report.version.created", ideaId: "x-y-z", version: 1, overallAfter: 1, verdictAfter: "maybe" })).toBe(false);
    expect(root(schemas.events, { ...base, type: "report.version.created", ideaId: "x-y-z", version: 1, overallAfter: 1, confidenceAfter: "none" })).toBe(false);
  });
});

describe("qa: dimensionKey, rescore and the rescore requests", () => {
  const rubric = ["a?", "b?", "c?", "d?"];
  const question = { id: "q-1", ideaId: "bakery-surplus-bread", by: "cfo", dimension: "unit economics", dimensionKey: "economics",
    question: "CAC?", why: "Unverified", rubric, status: "accepted", createdAt: NOW };
  const rescore = { status: "done", dimensionKey: "economics", runId: "rescore-0123456789ab", attempts: 1,
    fromVersion: 11, toVersion: 12, scoreBefore: 6, scoreAfter: 7, note: "ok" };
  const verdict = { questionId: "q-1", checks: rubric.map((c) => ({ check: c, passed: true, note: "ok" })), verdict: "accepted", summary: "Good" };

  it("accepts dimensionKey and rescore on a question", () => {
    expect(def(schemas.qa, "Question", { ...question, rescore })).toBe(true);
    expect(def(schemas.qa, "ProposedQuestion", { by: "cfo", dimension: "d", dimensionKey: "economics", question: "q", why: "w", rubric })).toBe(true);
    for (const status of ["running", "done", "unchanged", "failed", "skipped"]) {
      expect(def(schemas.qa, "Rescore", { status, dimensionKey: "economics", attempts: 0 })).toBe(true);
    }
  });
  it.each([
    ["uppercase dimensionKey", { dimensionKey: "Economics" }],
    ["attempts 4", { attempts: 4 }],
    ["attempts -1", { attempts: -1 }],
    ["unknown status", { status: "queued" }],
    ["note too long", { note: "x".repeat(201) }],
    ["extra field", { surprise: 1 }],
  ])("rejects a rescore with %s", (_n, patch) => {
    expect(def(schemas.qa, "Rescore", { ...rescore, ...patch })).toBe(false);
  });
  it("rejects a question with a bad dimensionKey", () => {
    expect(def(schemas.qa, "Question", { ...question, dimensionKey: "not a key" })).toBe(false);
  });
  it("AnswerResponse, RescoreRequest and RescoreAccepted", () => {
    expect(def(schemas.qa, "AnswerResponse", { verdict, question })).toBe(true);
    expect(def(schemas.qa, "AnswerResponse", { verdict, question, version: 12, patchError: "x", rescore })).toBe(true);
    expect(def(schemas.qa, "AnswerResponse", { question })).toBe(false);
    const answers = [{ questionId: "q-1", question: "CAC?", answer: "About 40", verdict: "accepted", findingIds: ["finding:founder:3"] }];
    const req = { ideaId: "bakery-surplus-bread", runId: "rescore-0123456789ab", persona: "cfo", dimensionKey: "economics", answers };
    expect(def(schemas.qa, "RescoreRequest", req)).toBe(true);
    expect(def(schemas.qa, "RescoreRequest", { ...req, answers: [] })).toBe(false);
    expect(def(schemas.qa, "RescoreRequest", { ...req, answers: Array(6).fill(answers[0]) })).toBe(false);
    expect(def(schemas.qa, "RescoreRequest", { ...req, answers: [{ ...answers[0], verdict: "rejected" }] })).toBe(false);
    expect(def(schemas.qa, "RescoreRequest", { ...req, answers: [{ ...answers[0], answer: "x".repeat(4001) }] })).toBe(false);
    expect(def(schemas.qa, "RescoreRequest", { ...req, persona: "nobody" })).toBe(false);
    // only the ids the API generates: its one-op allow-list is keyed on the prefix
    for (const runId of ["run-1", "rescore-1", "0123456789ab", "rescore-0123456789AB", "rescore-0123456789abc", "x-rescore-0123456789ab"])
      expect(def(schemas.qa, "RescoreRequest", { ...req, runId }), runId).toBe(false);
    expect(def(schemas.qa, "RescoreAccepted", { runId: "rescore-0123456789ab" })).toBe(true);
    expect(def(schemas.qa, "RescoreAccepted", {})).toBe(false);
  });
});

describe("qa: typed reasons for a skipped or failed re-score", () => {
  const rescore = { status: "failed", dimensionKey: "market", attempts: 1 };
  const SKIPS = ["legacy-report", "unassessed", "manual-score"];
  const FAILS = ["busy", "provider", "timeout", "interrupted", "cancelled", "budget", "validation", "internal", "rejected", "no_finding"];
  const REFUSALS = ["answering", "not_accepted", "running", "not_failed", "attempts", "no_dimension", "unassessed", "no_finding"];

  it("rejects an unknown failReason or skipReason", () => {
    expect(def(schemas.qa, "Rescore", { ...rescore, failReason: "something-new" })).toBe(false);
    expect(def(schemas.qa, "Rescore", { ...rescore, failReason: "rejected: stale base version" })).toBe(false);
    expect(def(schemas.qa, "Rescore", { ...rescore, status: "skipped", skipReason: "no-dimension" })).toBe(false);
  });
  it("accepts each listed reason, with the rejection detail in note", () => {
    for (const skipReason of SKIPS) expect(def(schemas.qa, "Rescore", { ...rescore, status: "skipped", skipReason }), skipReason).toBe(true);
    for (const failReason of FAILS) expect(def(schemas.qa, "Rescore", { ...rescore, failReason }), failReason).toBe(true);
    expect(def(schemas.qa, "Rescore", { ...rescore, failReason: "rejected", note: "stale base version" })).toBe(true);
  });
  it("still accepts old note-only rows", () => {
    for (const note of [...SKIPS, ...FAILS.slice(0, 8), "rejected: stale base version", "no-dimension", "anything else"])
      expect(def(schemas.qa, "Rescore", { ...rescore, note }), note).toBe(true);
    expect(def(schemas.qa, "Rescore", rescore)).toBe(true);
  });
  it("lists the retry refusal codes", () => {
    for (const code of REFUSALS) expect(def(schemas.qa, "RescoreRefusalCode", code), code).toBe(true);
    expect(def(schemas.qa, "RescoreRefusalCode", "busy")).toBe(false);
  });
  it("run.error may name the reason no_finding and nothing else", () => {
    const err = { runId: "r1", seq: 1, ts: NOW, type: "run.error", code: "validation", message: "m" };
    expect(root(schemas.events, err)).toBe(true);
    expect(root(schemas.events, { ...err, reason: "no_finding" })).toBe(true);
    expect(root(schemas.events, { ...err, reason: "other" })).toBe(false);
  });
});
