import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { InMemoryQaRepo } from "../src/qa-repo.js";
import { InMemoryRepo } from "../src/repo.js";
import { answerParas, buildReportPdf, slugify, splitLead, truncate } from "../src/pdf/report-pdf.js";
import { wrapSegments } from "../src/pdf/layout.js";
import { defaultEngine } from "../src/engine.js";
import { fakeEngine, seedReport } from "./fixtures.js";
import { input, questions, report, richInput, sources } from "./pdf-fixtures.js";
import { extract } from "./pdf-text.js";

const TOKEN = "fake-token-0000000000000000000000000000";
const H = { authorization: `Bearer ${TOKEN}`, "x-mye-user": "u1", "content-type": "application/json" };
const norm = (s: string) => s.replace(/\s+/g, " ");

let app: ReturnType<typeof createApp>;
const get = (path: string) => app.request(`/v1${path}`, { headers: H });

beforeEach(async () => {
  const qa = new InMemoryQaRepo();
  const repo = new InMemoryRepo();
  app = createApp({ repo, engine: fakeEngine, qa, internalToken: TOKEN, newId: () => "shiftplate" });
  await app.request("/v1/ideas", { method: "POST", headers: H, body: JSON.stringify({ raw: input.raw }) });
  await seedReport(repo, "u1", report);
  qa.addQuestions("shiftplate", [{ by: "customer", dimension: "customer_pull", question: questions[0]!.question, why: "Sizes the first pilot.", rubric: ["a", "b", "c", "d"] }], "2026-12-22T00:00:00.000Z", () => "q-1");
});

describe("GET /v1/ideas/:id/report.pdf", { timeout: 30_000 }, () => {
  it("serves a PDF with attachment headers", async () => {
    const res = await get("/ideas/shiftplate/report.pdf");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="hospital-canteen-surplus-for-night-shift-staff-report-v1.pdf"');
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(Buffer.from(bytes.slice(0, 5)).toString()).toBe("%PDF-");
    const t = await extract(bytes);
    expect(t.pages[0]).toContain("Below the gate");
    expect(t.pages[0]).toContain("Open questions");
    expect(t.pages.join(" ")).toContain("How many night-shift staff does one hospital site have?");
  });

  it("404s for an unknown idea, unknown version and a non-numeric version", async () => {
    expect((await get("/ideas/nope-nope/report.pdf")).status).toBe(404);
    expect((await get("/ideas/shiftplate/report.pdf?version=9")).status).toBe(404);
    expect((await get("/ideas/shiftplate/report.pdf?version=abc")).status).toBe(404);
    expect((await get("/ideas/shiftplate/report.pdf?version=0")).status).toBe(404);
  });

  it("404s when the idea has no report yet", async () => {
    await app.request("/v1/ideas", { method: "POST", headers: H, body: JSON.stringify({ raw: "An idea without a report", id: "empty-idea" }) });
    expect((await get("/ideas/empty-idea/report.pdf")).status).toBe(404);
  });

  it("honours ?version=N", async () => {
    const res = await get("/ideas/shiftplate/report.pdf?version=1");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("-report-v1.pdf");
    expect((await extract(new Uint8Array(await res.arrayBuffer()))).pages[0]).toContain("Version 1");
  });

  it("is guarded like the other idea routes", async () => {
    const closed = createApp({ repo: new InMemoryRepo(), engine: fakeEngine, userOf: () => null });
    expect((await closed.request("/v1/ideas/shiftplate/report.pdf")).status).toBe(401);
    const res = await app.request("/v1/ideas/shiftplate/report.pdf", { headers: { ...H, "x-mye-user": "u1" } });
    expect(res.status).toBe(200);
  });

  it("takes the overall from the engine", async () => {
    const engine = { ...fakeEngine, overall: async () => ({ overall: 7.25, verdict: "go" as const, assessed: 3, total: 4 }) };
    const a = createApp({ repo: new InMemoryRepo(), engine, internalToken: TOKEN, newId: () => "shiftplate" });
    await a.request("/v1/ideas", { method: "POST", headers: H, body: JSON.stringify({ raw: input.raw }) });
    await a.request("/v1/reports/shiftplate/versions", { method: "POST", headers: H, body: JSON.stringify({ ...report, version: 1 }) });
    const t = await extract(new Uint8Array(await (await a.request("/v1/ideas/shiftplate/report.pdf", { headers: H })).arrayBuffer()));
    expect(t.pages[0]).toContain("Passes the gate");
    expect(t.pages[0]).toContain("7.3 / 10");
  });

  it("works with the real engine", async () => {
    const a = createApp({ repo: new InMemoryRepo(), engine: defaultEngine(), internalToken: TOKEN, newId: () => "shiftplate" });
    await a.request("/v1/ideas", { method: "POST", headers: H, body: JSON.stringify({ raw: input.raw }) });
    await a.request("/v1/reports/shiftplate/versions", { method: "POST", headers: H, body: JSON.stringify({ ...report, version: 1 }) });
    const res = await a.request("/v1/ideas/shiftplate/report.pdf", { headers: H });
    expect(res.status).toBe(200);
  });
});

// PDF builds embed and subset fonts; under a parallel CI run they can exceed vitest's 5 s default.
describe("buildReportPdf content", { timeout: 30_000 }, () => {
  it("contains the verdict, scores, findings, grounding labels and sources in order", async () => {
    const t = await extract(await buildReportPdf(input));
    const all = norm(t.pages.join(" "));
    const first = t.pages[0]!;
    expect(first).toContain("Below the gate");
    expect(first).toContain("5.0 / 10");
    expect(first).toContain("gate 6.5");
    expect(first).toContain("2 cited");
    expect(first).toContain("1 from your profile");
    expect(first).toContain("1 estimate");
    expect(first).toContain("Poland (PL)");
    expect(first).toContain("Bootstrapped");
    for (const d of report.dimensions) expect(all).toContain(d.label);
    expect(all).toContain("5.2 Customer pull · 4.5");
    for (const f of report.findings) expect(all).toContain(norm(f.text).slice(0, 40));
    expect(all).toContain("From your profile");
    expect(all).not.toMatch(/node:private/);
    expect(all).toContain("Method: Interview count times a conservative conversion range");
    expect(all).toContain("Customer Voice");
    expect(all).toContain("Assumptions");
    expect(all).toContain("Tested by Compliance Analyst");
    expect(all).toMatch(/7 Questions and answers/);
    expect(all).toContain("Asked by Customer Voice");
    // every status is listed, grouped, with the founder's answer in full
    expect(all).toContain("Open (1)");
    expect(all).toContain("Answered or accepted (2)");
    expect(all).toContain("Rejected (1)");
    expect(all).toContain("Already settled question");
    expect(all).toContain("Founder's answer");
    expect(all).toContain("About forty staff on nights.");
    expect(all).toContain("Evaluator: accepted — Clear and specific.");
    expect(all).toContain("Evaluator: rejected");
    expect(all.indexOf("Open (1)")).toBeLessThan(all.indexOf("Answered or accepted (2)"));
    expect(all.indexOf("Answered or accepted (2)")).toBeLessThan(all.indexOf("Rejected (1)"));
    expect(first).toMatch(/Open questions 1 Answered 2/);
    // first-cited order: finding order is s12, then s11 -> [1] = Canteen market study, [2] = Food Donation Act
    const list = all.slice(all.indexOf("Sources", all.indexOf("Open questions")));
    expect(list.indexOf("[1] Canteen market size study")).toBeGreaterThan(-1);
    expect(list.indexOf("[2] Food Donation Act")).toBeGreaterThan(list.indexOf("[1] Canteen"));
    expect(list).toContain("Listed in the report but not cited by any finding [3] Suspicious scheme source");
    for (const s of sources) expect(all).toContain(s.title);
    expect(all).toContain("Cited [2]");
    expect(all).toContain("Cited [2][1]");
    expect(all).toContain("“Donors are not liable");
    expect(all).toContain("Accessed 2 Nov 2026");
  });

  it("numbers sources consistently and links only http(s)", async () => {
    const t = await extract(await buildReportPdf(input));
    expect(t.links).toEqual(["https://www.research.example.com/canteens.pdf", "https://laws.example.org/food-donation?section=2(a)", "http://press.example.net/a"]);
    expect(t.links.some((l) => l.startsWith("javascript"))).toBe(false);
    expect(norm(t.pages.join(" "))).toContain("javascript:alert(1)");
  });

  it("repeats header and footer on every page", async () => {
    const t = await extract(await buildReportPdf(richInput()));
    expect(t.pages.length).toBeGreaterThan(3);
    t.pages.forEach((p, i) => {
      expect(p).toContain("Due diligence report");
      expect(p).toContain("Hospital canteen surplus for night-shift staff");
      expect(p).toContain("Version 3 · 22 Dec 2026");
      expect(p).toContain(`Page ${i + 1} of ${t.pages.length}`);
      expect(p).toContain("Generated by myencubetore");
    });
  });

  it("is deterministic", async () => {
    const a = await buildReportPdf(richInput());
    const b = await buildReportPdf(richInput());
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
    expect(Buffer.from(await buildReportPdf(input)).equals(Buffer.from(await buildReportPdf(input)))).toBe(true);
  });

  it("replaces characters without a glyph and never crashes", async () => {
    const r = structuredClone(input);
    r.raw = "Zażółć gęślą jaźń ሰላም 😀 日本語";
    r.report.thesis = "Mixed: Привет, Ωmega, zł €£, Ethiopic ሰላም, emoji 😀 and \u0000 control \u202e bidi.";
    r.report.findings[0]!.text = "Ünïcödé résumé — 100 € and ሰላም 😀 text.";
    const t = await extract(await buildReportPdf(r));
    const all = norm(t.pages.join(" "));
    expect(all).toContain("Zażółć gęślą jaźń ??? ? ???");
    expect(all).toContain("Привет, Ωmega, zł €£, Ethiopic ???, emoji ? and control bidi.");
    expect(all).toContain("Ünïcödé résumé — 100 € and ??? ? text.");
  });

  it("omits the questions section when there are none and keeps numbering consistent", async () => {
    const t = await extract(await buildReportPdf({ ...input, questions: [] }));
    const all = norm(t.pages.join(" "));
    expect(all).not.toMatch(/\d Questions and answers/);
    expect(all).toMatch(/7 Sources/);
  });

  it("caps findings and sources and says so", async () => {
    const r = structuredClone(input);
    r.report.findings = Array.from({ length: 205 }, (_, i) => ({ id: `f:${i}`, persona: "intel" as const, dimension: "competition", text: `Finding number ${i}.`, grounding: { kind: "estimate" as const, method: "Rule of thumb" } }));
    r.report.sources = Array.from({ length: 503 }, (_, i) => ({ id: i + 1, title: `Source ${i + 1}`, publisher: "P", kind: "docs" as const, url: `https://e.example/${i}` }));
    const all = norm((await extract(await buildReportPdf(r))).pages.join(" "));
    expect(all).toContain("…and 5 more");
    expect(all).toContain("…and 3 more");
    expect(all).not.toContain("Finding number 204.");
  });

  it("never takes pathologically long on a rich report", async () => {
    await buildReportPdf(input);
    // A rich build takes ~0.4 s locally but several times that on shared CI runners with coverage
    // instrumentation, so this only guards against blow-ups (e.g. quadratic layout), not normal speed.
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      await buildReportPdf(richInput());
      best = Math.min(best, performance.now() - t0);
    }
    expect(best).toBeLessThan(10_000);
  });

  it("writes a sample when MYE_PDF_OUT is set", async () => {
    const dir = process.env.MYE_PDF_OUT;
    if (!dir) return;
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${dir}/rich.pdf`, await buildReportPdf(richInput()));
  });
});

describe("bundled fonts", () => {
  // pdf-lib's fontkit subsetter writes blank glyphs for fonts with a long `loca` table: keep them short.
  it.each(["Regular", "Bold", "Italic"])("Noto Sans %s has a short loca table and covers Polish, Greek and Cyrillic", (w) => {
    const buf = readFileSync(new URL(`../assets/fonts/NotoSans-${w}.ttf`, import.meta.url));
    const n = buf.readUInt16BE(4);
    let locFormat = -1;
    for (let i = 0; i < n; i++) {
      const rec = 12 + i * 16;
      if (buf.toString("ascii", rec, rec + 4) === "head") locFormat = buf.readInt16BE(buf.readUInt32BE(rec + 8) + 50);
    }
    expect(locFormat).toBe(0);
    expect(buf.length).toBeLessThan(500_000);
  });
});

describe("questions and answers", { timeout: 30_000 }, () => {
  it("prints long answers in full up to 4000 characters, then an ellipsis", () => {
    expect(answerParas("x".repeat(3999)).join("").length).toBe(3999);
    const cut = answerParas(`${"y".repeat(5000)}`).join("");
    expect(Array.from(cut).length).toBe(4001);
    expect(cut.endsWith("…")).toBe(true);
    expect(answerParas("one\n\ntwo")).toEqual(["one", "two"]);
  });
});

describe("helpers", () => {
  it("splitLead bolds a short first clause only", () => {
    expect(splitLead("Few rivals: two apps")).toEqual({ lead: "Few rivals:", rest: " two apps" });
    expect(splitLead("Price is 4.5 euros here. More")).toEqual({ lead: "Price is 4.5 euros here.", rest: " More" });
    expect(splitLead("Lead — rest")).toEqual({ lead: "Lead ", rest: "— rest" });
    expect(splitLead(`${"x".repeat(70)}: late`).lead).toBe("");
    expect(splitLead("no punctuation").lead).toBe("");
  });
  it("slugify is ASCII, bounded and has a fallback", () => {
    expect(slugify("Zażółć gęślą — Jaźń!")).toBe("zazoc-gesla-jazn");
    expect(slugify("日本語")).toBe("report");
    expect(slugify("a".repeat(100)).length).toBe(60);
  });
  it("truncate adds an ellipsis", () => {
    expect(truncate("abcdef", 4)).toBe("abc…");
    expect(truncate("abc", 4)).toBe("abc");
  });
  it("wrapSegments wraps to width, breaks long words and keeps adjacent segments together", () => {
    const m = (t: string) => t.length * 5;
    const s = (text: string) => ({ text, font: "regular" as const, size: 10, color: [0, 0, 0] as const });
    const lines = wrapSegments([s("aaa bbb ccc ddd")], 40, (t) => m(t));
    expect(lines.map((l) => l.items.map((i) => i.text).join(""))).toEqual(["aaa bbb", "ccc ddd"]);
    expect(wrapSegments([s("x".repeat(30))], 50, (t) => m(t)).length).toBe(3);
    const glued = wrapSegments([s("aaaa "), s("[1]"), s("[2]")], 40, (t) => m(t));
    expect(glued.map((l) => l.items.map((i) => i.text).join(""))).toEqual(["aaaa", "[1][2]"]);
  });
});

describe("assessed dimensions in the PDF", { timeout: 30_000 }, () => {
  const partial = (): typeof report => ({ ...report, dimensions: report.dimensions.map((d, i) => (i === 0 ? { ...d } : { ...d, assessed: false })) });

  it("shows Not assessed, the basis line and an Incomplete chip", async () => {
    const r = partial();
    const t = await extract(await buildReportPdf({ ...input, report: r, overall: 6.2, passesGate: false, verdict: "incomplete", assessed: 1, total: r.dimensions.length }));
    const all = norm(t.pages.join(" "));
    expect(t.pages[0]).toContain("Incomplete");
    expect(t.pages[0]).toContain(`6.2 / 10`);
    expect(t.pages[0]).toContain(`based on 1 of ${r.dimensions.length} dimensions`);
    expect(t.pages[0]).not.toContain("Below the gate");
    expect(all).toContain("Not assessed");
    expect(all.match(/Not assessed/g)!.length).toBeGreaterThanOrEqual(2 * (r.dimensions.length - 1));
  });

  it("legacy reports (no flags, no verdict) render as before", async () => {
    const t = await extract(await buildReportPdf(input));
    const all = norm(t.pages.join(" "));
    expect(all).not.toContain("Not assessed");
    expect(all).not.toContain("Incomplete");
    expect(t.pages[0]).toContain("Below the gate");
    expect(t.pages[0]).toContain("gate 6.5");
  });

  it("the route passes the engine's verdict and counts through", async () => {
    const repo = new InMemoryRepo();
    const engine = { ...fakeEngine, overall: async () => ({ overall: 4.4, verdict: "incomplete" as const, assessed: 1, total: 3 }) };
    const a = createApp({ repo, engine, internalToken: TOKEN, newId: () => "shiftplate" });
    await a.request("/v1/ideas", { method: "POST", headers: H, body: JSON.stringify({ raw: input.raw }) });
    await seedReport(repo, "u1", partial());
    const t = await extract(new Uint8Array(await (await a.request("/v1/ideas/shiftplate/report.pdf", { headers: H })).arrayBuffer()));
    expect(t.pages[0]).toContain("based on 1 of 3 dimensions");
    expect(t.pages[0]).toContain("Incomplete");
  });
});
