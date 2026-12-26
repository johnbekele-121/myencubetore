import { beforeEach, describe, expect, it } from "vitest";
import { assess } from "@mye/engine";
import { rubrics } from "@mye/contracts/rubrics";
import type { BuildPlan, PrototypeSpec, Report, VersionSummary } from "@mye/contracts";
import { createApp } from "../src/app.js";
import { defaultEngine } from "../src/engine.js";
import { buildBundleFiles } from "../src/export.js";
import { InMemoryRepo } from "../src/repo.js";
import { buildReportPdf } from "../src/pdf/report-pdf.js";
import { gateReasons } from "../src/stages.js";
import { report1 } from "./fixtures.js";
import { extract } from "./pdf-text.js";
import { H, personaPatches, skeleton, TOKEN, type Scored } from "./scoring-fixtures.js";

/** Made-up ideas: cargo-bike rental (go), bakery surplus bread (no-go by dealbreaker, needs-evidence). */
const all = (score: number, evidence: Scored["evidence"]): Record<string, Scored> =>
  Object.fromEntries(["market", "problem", "customer", "competition", "regulatory", "feasibility", "gtm", "economics", "founder"].map((k) => [k, { score, evidence }]));
const norm = (s: string) => s.replace(/\s+/g, " ");

const proto: PrototypeSpec = { ideaId: "x", version: 1, summary: "A tiny ordering flow.", features: [{ id: "F1", title: "Order", description: "Order a loaf", priority: "must" }], screens: [{ id: "S1", name: "Menu", purpose: "Pick a loaf", elements: ["list"] }] };
const plan: BuildPlan = { ideaId: "x", version: 1, phases: [{ id: "P1", name: "Pilot", goal: "One bakery", weeks: 6, deliverables: ["MVP"] }], stack: [{ layer: "web", choice: "React", why: "Known" }], staffing: [{ role: "Founder", count: 1, source: "founder" }], finance: {} };

let repo: InMemoryRepo;
let app: ReturnType<typeof createApp>;
const call = (path: string, init: RequestInit = {}) => app.request(`/v1${path}`, { headers: H, ...init });
const post = (path: string, body: unknown) => call(path, { method: "POST", body: JSON.stringify(body) });

async function build(id: string, spec: Record<string, Scored>): Promise<{ report: Report; summary: VersionSummary }> {
  await post("/ideas", { raw: id === "cargobike" ? "Cargo bike rental for small city shops" : "Bakery surplus bread sold at closing time", id });
  await post(`/reports/${id}/versions`, skeleton(id));
  for (const p of personaPatches(id, spec)) {
    const idea = (await (await call(`/ideas/${id}`)).json()) as { currentVersion: number };
    expect((await post(`/reports/${id}/patches`, { ...p, baseVersion: idea.currentVersion })).status).toBe(201);
  }
  return (await (await call(`/reports/${id}/versions/latest`)).json()) as { report: Report; summary: VersionSummary };
}
const pdfText = async (id: string) => {
  const res = await call(`/ideas/${id}/report.pdf`);
  expect(res.status).toBe(200);
  return extract(new Uint8Array(await res.arrayBuffer()));
};
const md = (r: Report, a = assess(r)) => {
  const files = buildBundleFiles({ ideaId: r.ideaId, raw: "An idea", report: r, assessment: a, prototype: { ...proto, ideaId: r.ideaId }, plan: { ...plan, ideaId: r.ideaId }, questions: [] });
  const text = (p: string) => files.find((f) => f.path === p)!.content;
  const plain = (t: string) => t.replace(/\u200b/g, ""); // esc() keeps "6.5" from starting a list item with a zero-width space
  return { readme: plain(text("README.md")), report: plain(text("docs/report.md")) };
};

beforeEach(() => {
  repo = new InMemoryRepo();
  app = createApp({ repo, engine: defaultEngine(), internalToken: TOKEN, newId: () => "cargobike" });
});

describe("PDF and markdown for the five verdicts", { timeout: 60_000 }, () => {
  it("go: label, confidence, lens, scores table with band, share, rationale; no dealbreaker box", async () => {
    const v = await build("cargobike", all(8, "cited"));
    const t = await pdfText("cargobike");
    const p1 = norm(t.pages[0]!);
    expect(p1).toContain("Verdict Go");
    expect(p1).toContain("Medium confidence");
    expect(p1).toContain("Bootstrapped weights");
    expect(p1).toContain("8.0 / 10");
    expect(p1).not.toContain("Dealbreakers");
    expect(p1).not.toContain("Evidence needed");
    const text = norm(t.pages.join(" "));
    const large = rubrics["market"]!.bands[3]!; // score 8 is band 4 of 5
    expect(text).toContain(`Band 4 of 5, ${large.name}`);
    expect(text).toContain(large.summary.slice(0, 30));
    expect(text).toContain("weight 17%"); // economics 3/18
    expect(text).toContain("medium confidence");
    expect(text).toContain("Why: Meets the band criteria for market");
    expect(text).toContain("Would change with: A second independent source");

    const m = md(v.report);
    expect(m.readme).toContain("- Verdict: Go");
    expect(m.readme).toContain("- Overall score: 8 (gate 6.5)");
    expect(m.readme).toContain("- Confidence: Medium");
    expect(m.readme).toContain("- Lens: Bootstrapped weights");
    expect(m.report).toContain("| Dimension | Score | Band | Confidence | Weight share | Owner |");
    expect(m.report).toContain(`| Market size | 8 | ${large.name} | Medium | 6% | market |`);
    expect(m.report).toContain("## Rationale");
    expect(m.report).not.toContain("## Dealbreakers");
    expect(m.report).not.toContain("## Evidence needed");
  });

  it("no-go by dealbreaker: label and a dealbreakers box", async () => {
    const v = await build("bakery", { ...all(8, "cited"), customer: { score: 2, evidence: "cited" } });
    expect(v.summary.verdict).toBe("no-go");
    const t = await pdfText("bakery");
    const p1 = norm(t.pages[0]!);
    expect(p1).toContain("Verdict No-go");
    const allText = norm(t.pages.join(" "));
    expect(allText).toContain("Dealbreakers");
    expect(allText).toContain("Customer pull scored 2 with medium confidence: blocks Go");
    const m = md(v.report);
    expect(m.readme).toContain("- Verdict: No-go");
    expect(m.readme).toContain("- Dealbreakers: Customer pull scored 2 with medium confidence: blocks Go");
    expect(m.report).toContain("## Dealbreakers");
  });

  it("needs-evidence: an Evidence needed list from missingEvidence and each nextLevel", async () => {
    const v = await build("bakery", all(7, "estimate"));
    const a = v.summary.assessment!;
    expect(a.verdict).toBe("needs-evidence");
    const t = await pdfText("bakery");
    const p1 = norm(t.pages[0]!);
    expect(p1).toContain("Verdict Needs evidence");
    const all2 = norm(t.pages.join(" "));
    expect(all2).toContain("Evidence needed");
    expect(all2).toContain("Market size: for medium confidence: one more cited source, or an accepted founder answer");
    const m = md(v.report);
    expect(m.readme).toContain("- Verdict: Needs evidence");
    expect(m.report).toContain("## Evidence needed");
    for (const key of a.missingEvidence) expect(m.report).toContain(`- ${v.report.dimensions.find((d) => d.key === key)!.label}: for medium confidence`);
  });

  it("is deterministic: the same stored version gives byte-identical PDFs and markdown", async () => {
    const v = await build("cargobike", all(8, "cited"));
    const a = await (await call("/ideas/cargobike/report.pdf")).arrayBuffer();
    const b = await (await call("/ideas/cargobike/report.pdf")).arrayBuffer();
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
    expect(md(v.report)).toEqual(md(v.report));
  });
});

describe("legacy reports render with their old verdict", { timeout: 60_000 }, () => {
  const legacy = (): Report => ({ ...report1, ideaId: "shiftplate", dimensions: report1.dimensions.map((d) => ({ ...d })) });

  it("PDF: Below the gate / Passes the gate / Incomplete as before, no confidence or band", async () => {
    const r = legacy();
    const below = norm((await extract(await buildReportPdf({ ideaId: "shiftplate", raw: "Hospital canteen surplus", report: r, assessment: assess(r) }))).pages.join(" "));
    expect(below).toContain("Below the gate");
    expect(below).toContain("weight 1.25");
    expect(below).not.toContain("confidence");
    expect(below).not.toContain("Band ");
    const hi = { ...r, dimensions: r.dimensions.map((d) => ({ ...d, score: 9 })) };
    expect(norm((await extract(await buildReportPdf({ ideaId: "shiftplate", raw: "x", report: hi, assessment: assess(hi) }))).pages[0]!)).toContain("Passes the gate");
    const none = { ...r, dimensions: r.dimensions.map((d) => ({ ...d, assessed: false })) };
    expect(norm((await extract(await buildReportPdf({ ideaId: "shiftplate", raw: "x", report: none, assessment: assess(none) }))).pages[0]!)).toContain("Incomplete");
  });

  it("markdown: the old verdict lines and table", () => {
    const r = legacy();
    const m = md(r);
    expect(m.readme).toContain("- Overall score: 6.055555555555555");
    expect(m.readme).toContain("- Gate (6.5): not passed");
    expect(m.readme).not.toContain("- Verdict:");
    expect(m.report).toContain("| Dimension | Score | Weight | Owner |");
    expect(m.report).toContain("| Competition | 6.5 | 1.25 | intel |");
    expect(m.report).toContain("Overall score 6.055555555555555; gate 6.5 not passed.");
  });

  it("an old stored version exports through the route with the same verdict (computed on read)", async () => {
    await post("/ideas", { raw: "Hospital canteen surplus for night-shift staff", id: "shiftplate" });
    await repo.appendVersion("u1", "shiftplate", { report: { ...legacy(), version: 1 }, summary: { version: 1, author: "system:pipeline", reason: "Initial report", overall: 6.06, createdAt: report1.createdAt } });
    const res = await call("/ideas/shiftplate/report.pdf");
    expect(res.status).toBe(200);
    expect(norm((await extract(new Uint8Array(await res.arrayBuffer()))).pages[0]!)).toContain("Below the gate");
  });
});

describe("gateReasons (pure)", () => {
  const r = skeleton("cargobike");
  const withScores = (spec: Record<string, number>): Report => ({ ...r, scoringModel: 2, dimensions: r.dimensions.map((d) => ({ ...d, assessed: d.key in spec, score: spec[d.key] ?? 5 })) });
  it("go has none; incomplete keeps its message", () => {
    expect(gateReasons({ ...assess(withScores({})), verdict: "go" }, r)).toEqual([]);
    expect(gateReasons(assess(withScores({})), r)).toEqual(["Report incomplete: 0 of 9 dimensions assessed. Re-run due diligence."]);
  });
  it("falls back to the overall when no specific reason exists", () => {
    const a = { ...assess(withScores({})), verdict: "conditional" as const, reasons: [] };
    expect(gateReasons(a, r)).toEqual([`overall 0 is below the gate 6.5`]);
  });
});

