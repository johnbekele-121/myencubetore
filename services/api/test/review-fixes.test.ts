import { describe, expect, it } from "vitest";
import { assess } from "@mye/engine";
import { schemas } from "@mye/contracts";
import type { Assessment, AssessmentReason, Question, Report, ReportPatch } from "@mye/contracts";
import { createApp } from "../src/app.js";
import { defaultEngine, type EngineClient } from "../src/engine.js";
import { code, esc } from "../src/export.js";
import { flat } from "../src/pdf/report-pdf.js";
import { buildReportPdf } from "../src/pdf/report-pdf.js";
import { buildBundleFiles } from "../src/export.js";
import { sanitizeEvaluatorPatch } from "../src/qa-rules.js";
import { InMemoryRepo } from "../src/repo.js";
import { gateReasons } from "../src/stages.js";
import { stripInvisible } from "../src/text-clean.js";
import { fmtPair, reasonText } from "../src/verdict-text.js";
import { report1 } from "./fixtures.js";
import { extract } from "./pdf-text.js";
import { H, personaPatches, skeleton, TOKEN, type Scored } from "./scoring-fixtures.js";

const KEYS = ["market", "problem", "customer", "competition", "regulatory", "feasibility", "gtm", "economics", "founder"];
const spec = (over: Record<string, Scored>): Record<string, Scored> => ({ ...Object.fromEntries(KEYS.map((k) => [k, { score: 8, evidence: "cited" as const }])), ...over });
const norm = (s: string) => s.replace(/\s+/g, " ");

async function scored(s: Record<string, Scored>): Promise<Report> {
  const e = defaultEngine();
  let r: Report = { ...skeleton("cargobike"), scoringModel: 2, dimensions: skeleton("cargobike").dimensions.map((d) => ({ ...d, assessed: false })) };
  for (const p of personaPatches("cargobike", s)) r = { ...(await e.applyPatch(r, { ...p, baseVersion: r.version } as never)).report, version: r.version + 1 };
  return r;
}

describe("1 gate reasons are true (ADR case H)", () => {
  const LABEL = "Customer pull scored low on thin evidence: confirm or disprove it before moving on";
  it("every reason code in the contract has text", () => {
    const codes = (schemas.engine as unknown as { $defs: { Reason: { properties: { code: { enum: AssessmentReason["code"][] } } } } }).$defs.Reason.properties.code.enum;
    expect(codes.length).toBeGreaterThanOrEqual(8);
    const a = assess(skeleton("cargobike"));
    for (const c of codes) expect(reasonText({ code: c, dimension: "customer" }, a, skeleton("cargobike")).length, c).toBeGreaterThan(3);
  });

  it("case H: real assess, gate reason, PDF and markdown say the same true thing", async () => {
    const r = await scored(spec({ customer: { score: 2, evidence: "estimate" } }));
    const a = assess(r);
    expect(a.verdict).toBe("conditional");
    expect(a.overall).toBeGreaterThanOrEqual(a.gate);
    expect(a.reasons.map((x) => x.code)).toContain("unconfirmed-low-score");
    const reasons = gateReasons(a, r);
    expect(reasons).toContain(LABEL);
    expect(reasons.join(" ")).not.toMatch(/below the gate/);
    const pdf = norm((await extract(await buildReportPdf({ ideaId: "cargobike", raw: "Cargo bike rental", report: r, assessment: a }))).pages.join(" "));
    expect(pdf).toContain("Conditions for Go");
    expect(pdf).toContain(LABEL);
    const files = buildBundleFiles({ ideaId: "cargobike", raw: "x", report: r, assessment: a, prototype: { ideaId: "cargobike", version: 1, summary: "s", features: [{ id: "F1", title: "t", description: "d", priority: "must" }], screens: [{ id: "S1", name: "n", purpose: "p", elements: ["e"] }] }, plan: { ideaId: "cargobike", version: 1, phases: [{ id: "P1", name: "n", goal: "g", weeks: 1, deliverables: ["d"] }], stack: [{ layer: "web", choice: "c", why: "w" }], staffing: [{ role: "r", count: 1, source: "founder" }], finance: {} }, questions: [] });
    const md = files.find((f) => f.path === "docs/report.md")!.content.replace(/\u200b/g, "");
    expect(md).toContain("## Conditions");
    expect(md).toContain(LABEL.replace(/:/g, ":"));
  });

  it("never says below the gate when the overall is not below it", () => {
    const a = { ...assess(skeleton("cargobike")), model: 2 as const, verdict: "conditional" as const, overall: 7, gate: 6.5, reasons: [] } as Assessment;
    expect(gateReasons(a, skeleton("cargobike"))[0]).not.toMatch(/below the gate/);
  });
});

describe("2 rounding never contradicts itself", () => {
  it("fmtPair keeps one decimal unless the two round to the same text", () => {
    expect(fmtPair(6.2, 6.5)).toEqual(["6.2", "6.5"]);
    expect(fmtPair(7, 6.5)).toEqual(["7", "6.5"]);
    expect(fmtPair(6.46, 6.5)).toEqual(["6.46", "6.50"]);
    expect(fmtPair(6.499, 6.5)).toEqual(["6.499", "6.500"]);
    expect(fmtPair(6.5, 6.5)).toEqual(["6.5", "6.5"]);
    expect(fmtPair(6, 6.5, 1)).toEqual(["6.0", "6.5"]);
  });
  it("gate text and PDF show two decimals for 6.46 against 6.5", async () => {
    const a = { ...assess(skeleton("cargobike")), model: 2 as const, verdict: "conditional" as const, overall: 6.46, gate: 6.5, reasons: [{ code: "below-gate" as const }] } as Assessment;
    expect(gateReasons(a, skeleton("cargobike"))).toEqual(["overall 6.46 is below the gate 6.50"]);
    const t = norm((await extract(await buildReportPdf({ ideaId: "cargobike", raw: "x", report: { ...skeleton("cargobike"), scoringModel: 2 }, assessment: a }))).pages.join(" "));
    expect(t).toContain("6.46 / 10");
    expect(t).toContain("gate 6.50");
  }, 30_000);
});

describe("3 API rejections carry a code", () => {
  const send = async (app: ReturnType<typeof createApp>, path: string, body: unknown) => app.request(`/v1${path}`, { method: "POST", headers: H, body: JSON.stringify(body) });
  const setup = async () => {
    const app = createApp({ repo: new InMemoryRepo(), engine: defaultEngine(), internalToken: TOKEN, newId: () => "cargobike" });
    await send(app, "/ideas", { raw: "Cargo bike rental for small city shops", id: "cargobike" });
    await send(app, "/reports/cargobike/versions", skeleton("cargobike"));
    return app;
  };
  const patch = (ops: unknown[], author: object = { kind: "persona", id: "compliance", runId: "r" }) => ({ ideaId: "cargobike", baseVersion: 1, author, reason: "test patch", ops });
  const code = async (res: Response) => ((await res.json()) as { code?: string }).code;
  const finding = { id: "f-compliance-a", persona: "compliance", dimension: "regulatory", text: "Cycle lanes need no permit.", grounding: { kind: "estimate", method: "Read the city bylaw summary" } };

  it("finding.answer on a patch and on an initial report: invalid", async () => {
    const app = await setup();
    const res = await send(app, "/reports/cargobike/patches", patch([{ op: "addFinding", finding: { ...finding, answer: { questionId: "q-1", verdict: "accepted" } } }]));
    expect([res.status, await code(res)]).toEqual([422, "invalid"]);
    const app2 = createApp({ repo: new InMemoryRepo(), engine: defaultEngine(), internalToken: TOKEN, newId: () => "cargobike" });
    await send(app2, "/ideas", { raw: "Cargo bike rental for small city shops", id: "cargobike" });
    const bad = { ...skeleton("cargobike"), findings: [{ ...finding, answer: { questionId: "q-1", verdict: "accepted" } }] };
    const r2 = await send(app2, "/reports/cargobike/versions", bad);
    expect([r2.status, await code(r2)]).toEqual([422, "invalid"]);
  });
  it("fitRequirements on an initial report: refused and nothing stored", async () => {
    const app = createApp({ repo: new InMemoryRepo(), engine: defaultEngine(), internalToken: TOKEN, newId: () => "cargobike" });
    await send(app, "/ideas", { raw: "Cargo bike rental for small city shops", id: "cargobike" });
    const fitRequirements = (["legal", "ops", "ai"] as const).map((capability) => ({ capability, level: "strong", critical: true, reason: "synthetic reason" }));
    const res = await send(app, "/reports/cargobike/versions", { ...skeleton("cargobike"), fitRequirements });
    const body = (await res.json()) as { error: string; code: string };
    expect([res.status, body.code, body.error]).toEqual([422, "invalid", "fitRequirements is set by the intake persona only"]);
    expect((await app.request("/v1/reports/cargobike/versions/latest", { headers: H })).status).toBe(404);
    expect((await send(app, "/reports/cargobike/versions", skeleton("cargobike"))).status).toBe(201);
  });
  it("ownership 403 keeps its status and has a code", async () => {
    const app = await setup();
    const res = await send(app, "/reports/cargobike/patches", patch([{ op: "setScore", dimension: "competition", score: 6 }]));
    expect([res.status, await code(res)]).toEqual([403, "forbidden"]);
  });
  it("grounding 422 is ungrounded; a persona manual score is invalid", async () => {
    const app = await setup();
    const ung = await send(app, "/reports/cargobike/patches", patch([{ op: "addFinding", finding: { ...finding, grounding: { kind: "cited", sourceIds: [99] } } }]));
    expect([ung.status, await code(ung)]).toEqual([422, "ungrounded"]);
    const man = await send(app, "/reports/cargobike/patches", patch([{ op: "setScore", dimension: "regulatory", score: 6, manual: true }]));
    expect([man.status, await code(man)]).toEqual([422, "invalid"]);
  });
});

describe("4 compute-on-read is cached per idea and version", () => {
  it("assesses an old version once across list, read and PDF", async () => {
    let calls = 0;
    const real = defaultEngine();
    const engine: EngineClient = { applyPatch: (r, p) => real.applyPatch(r, p), assess: async (r) => (calls++, real.assess(r)) };
    const repo = new InMemoryRepo();
    const app = createApp({ repo, engine, internalToken: TOKEN, newId: () => "shiftplate" });
    await app.request("/v1/ideas", { method: "POST", headers: H, body: JSON.stringify({ raw: "Hospital canteen surplus for night-shift staff", id: "shiftplate" }) });
    await repo.appendVersion("u1", "shiftplate", { report: { ...report1, version: 1 }, summary: { version: 1, author: "system:pipeline", reason: "Initial report", overall: 6, createdAt: report1.createdAt } });
    for (let i = 0; i < 3; i++) {
      await app.request("/v1/reports/shiftplate/versions", { headers: H });
      await app.request("/v1/reports/shiftplate/versions/1", { headers: H });
    }
    await app.request("/v1/ideas/shiftplate/report.pdf", { headers: H });
    expect(calls).toBe(1);
    expect((await repo.getVersion("shiftplate", 1))!.summary).not.toHaveProperty("assessment");
  }, 30_000);
});

describe("5 the question's dimension decides where an answer counts", () => {
  const r: Report = { ...skeleton("cargobike"), scoringModel: 2 };
  const q = (over: Partial<Question> = {}): Question => ({ id: "q-1", ideaId: "cargobike", by: "compliance", dimension: "Permit?", question: "Does the city need a permit?", why: "x", rubric: ["a", "b", "c", "d"], status: "open", createdAt: "2026-12-22T00:00:00.000Z", ...over });
  const ops = (dim?: string): ReportPatch["ops"] => [{ op: "addFinding" as const, finding: { id: "f", persona: "compliance" as const, text: "Founder says no permit.", ...(dim ? { dimension: dim } : {}), grounding: { kind: "estimate" as const, method: "founder answer" } } }];
  const finding = (o: ReturnType<typeof sanitizeEvaluatorPatch>) => (o.ops[0] as { finding: { dimension?: string; answer?: unknown } }).finding;

  it("overrides a dimension the evaluator picked, using the owner fallback", () => {
    const f = finding(sanitizeEvaluatorPatch(r, q(), "accepted", 1, ops("economics")));
    expect(f.dimension).toBe("regulatory");
    expect(f.answer).toEqual({ questionId: "q-1", verdict: "accepted" });
  });
  it("prefers the question's stored dimensionKey", () => {
    expect(finding(sanitizeEvaluatorPatch(r, q({ dimensionKey: "feasibility" }), "partial", 1, ops("market"))).dimension).toBe("feasibility");
  });
  it("with no resolvable dimension the finding is stored without the answer stamp", () => {
    const f = finding(sanitizeEvaluatorPatch(r, q({ by: "customer" }), "accepted", 1, ops("problem"))); // customer owns two dimensions
    expect(f.answer).toBeUndefined();
    expect(f.dimension).toBe("problem"); // unstamped: it counts as evidence only if a score names it
  });
});

describe("6 invisible and bidi characters are stripped from exports", () => {
  const bad = ["\u200b", "\u200e", "\u202a", "\u202e", "\u2060", "\u2066", "\u2069", "\ufeff"];
  const dirty = `a${bad.join("b")}c`;
  it("shared helper, markdown esc and code, and the PDF flat", () => {
    expect(stripInvisible(dirty)).toBe("abbbbbbbc");
    expect(esc(dirty)).toBe("abbbbbbbc");
    expect(code(dirty)).toBe("`abbbbbbbc`");
    expect(flat(dirty)).toBe("abbbbbbbc");
  });
  it("source files contain no literal invisible characters", async () => {
    const { readFileSync } = await import("node:fs");
    for (const f of ["../src/text-clean.ts", "./review-fixes.test.ts"]) expect(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/.test(readFileSync(new URL(f, import.meta.url), "utf8"))).toBe(false);
  });
});
