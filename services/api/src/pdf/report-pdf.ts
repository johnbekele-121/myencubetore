import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import fontkit from "@pdf-lib/fontkit";
import { PDFDocument, type PDFFont, rgb } from "pdf-lib";
import type { Assessment, Finding, Question, Report, Source } from "@mye/contracts";
import { stripInvisible } from "../text-clean.js";
import { bandOf, CONFIDENCE_LABEL, conditionTexts, dealbreakerTexts, dimensionOf, evidenceNeeded, LENS_LABEL, fmtPair, shareText, VERDICT_LABEL } from "../verdict-text.js";
import { Doc, type FontKey, heightOf, hex, type Rgb, type Seg, wrapSegments } from "./layout.js";

/**
 * Deterministic PDF of a stored report version. No model call: every word comes from the stored report,
 * the idea and the Q&A store. All of it is untrusted text, which pdf-lib draws literally; it is only
 * cleaned of control characters and of characters the embedded font has no glyph for.
 */

export interface ReportPdfInput {
  ideaId: string;
  /** The idea as the founder wrote it. */
  raw: string;
  /** Clean title and one-sentence summary of the idea, when it has them. */
  title?: string;
  summary?: string;
  report: Report;
  /** From the score engine (never computed here): overall, verdict, confidence, weights, dealbreakers, gate. Model 1 renders as before. */
  assessment: Assessment;
  questions?: readonly Question[];
}

export const MAX_FINDINGS_PER_DIMENSION = 200;
export const MAX_SOURCES = 500;
const MAX_LIST = 500;
const MAX_REFS = 12;
const QUOTE_MAX = 300;
const IDEA_MAX = 1200;

/* Palette: docs/ui/DESIGN.md light tokens. Status colours only for verdict and grounding. */
const C = {
  text: hex("#14181f"),
  muted: hex("#5a6472"),
  border: hex("#dde1e7"),
  surface2: hex("#eef0f3"),
  accent: hex("#0f6f66"),
  accentSoft: hex("#e3f0ee"),
  good: hex("#1f7a4a"),
  goodBg: hex("#e6f2ea"),
  warn: hex("#9a5b00"),
  warnBg: hex("#f8eddb"),
  crit: hex("#b42d22"),
  critBg: hex("#f8e3e0"),
} as const;

const PERSONA_NAMES: Record<string, string> = {
  intake: "Intake Strategist",
  market: "Market Analyst",
  customer: "Customer Voice",
  intel: "Competitive Intel",
  compliance: "Compliance Analyst",
  tech: "Technical Architect",
  bizdev: "Business Developer",
  cfo: "Financial Modeler",
  redteam: "Red Team Investor",
  founder: "Founder Fit",
  ic: "Investment Committee",
};
const FUNDING: Record<string, string> = { bootstrapped: "Bootstrapped", angel: "Angel", vc: "Venture capital", grant: "Grant" };
const STATUS: Record<string, string> = { open: "Open", pass: "Passed", fail: "Failed" };

const FONT_DIR = fileURLToPath(new URL("../../assets/fonts/", import.meta.url));
const FONT_FILES: Record<FontKey, string> = { regular: "NotoSans-Regular.ttf", bold: "NotoSans-Bold.ttf", italic: "NotoSans-Italic.ttf" };
let fontBytes: Promise<Record<FontKey, Uint8Array>> | undefined;
function loadFontBytes() {
  fontBytes ??= Promise.all((Object.keys(FONT_FILES) as FontKey[]).map(async (k) => [k, new Uint8Array(await readFile(FONT_DIR + FONT_FILES[k]))] as const)).then(
    (e) => Object.fromEntries(e) as Record<FontKey, Uint8Array>,
  );
  fontBytes.catch(() => (fontBytes = undefined));
  return fontBytes;
}

export const personaName = (id: string): string => PERSONA_NAMES[id] ?? id;

/** One line, no control or invisible characters. */
export function flat(text: unknown): string {
  return stripInvisible(String(text ?? ""))
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Truncates to `max` code points with an ellipsis. */
export function truncate(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("").trimEnd()}…`;
}

/** First clause (up to ":", "." or "—") when it is short enough to bold; the sentence-ending marks must be followed by a space. */
export function splitLead(text: string): { lead: string; rest: string } {
  const m = /(:|\.|—)(?=\s|$)/.exec(text);
  if (!m || m.index === 0 || m.index >= 60) return { lead: "", rest: text };
  const cut = m[1] === "—" ? m.index : m.index + 1;
  return { lead: text.slice(0, cut), rest: text.slice(cut) };
}

const ANSWER_MAX = 4000;
/** Answer paragraphs (one per line), cleaned, cut at ANSWER_MAX characters in total with an ellipsis. */
export function answerParas(text: string): string[] {
  const out: string[] = [];
  let left = ANSWER_MAX;
  for (const para of String(text ?? "").split(/\r?\n/).map(flat).filter(Boolean)) {
    const len = Array.from(para).length;
    if (len > left) {
      out.push(truncate(para, left + 1));
      break;
    }
    out.push(para);
    left -= len;
  }
  return out;
}

export function slugify(text: string, max = 60): string {
  const s = text
    .normalize("NFKD")
    .replace(/[^\x00-\x7f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
  return s || "report";
}

export const ideaTitle = (raw: string): string => {
  const line = flat((raw.split("\n").find((l) => l.trim()) ?? "").trim());
  return line ? truncate(line, 72) : "Untitled idea";
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function dateText(iso: string | undefined): string {
  const d = iso ? new Date(iso) : undefined;
  return d && !Number.isNaN(d.getTime()) ? `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}` : "";
}

/** The printable form of a source URL: the parsed href when it is http(s), else the cleaned text and no link. */
export function safeLink(url: string): { text: string; href?: string } {
  const cleaned = flat(url);
  try {
    const u = new URL(url.trim());
    if (u.protocol === "http:" || u.protocol === "https:") return { text: u.href, href: u.href };
  } catch {
    /* not a URL: printed as text */
  }
  return { text: cleaned };
}

const domainOf = (url: string): string => {
  const l = safeLink(url);
  return l.href ? new URL(l.href).hostname.replace(/^www\./, "") : "";
};
const kindLabel = (k: string) => (k ? k.charAt(0).toUpperCase() + k.slice(1).replace(/-/g, " ") : "");

function marketName(code: string): string {
  try {
    const n = new Intl.DisplayNames(["en"], { type: "region" }).of(code);
    return n && n !== code ? `${n} (${code})` : code;
  } catch {
    return code;
  }
}

export async function buildReportPdf(input: ReportPdfInput): Promise<Uint8Array> {
  const { report } = input;
  const bytes = await loadFontBytes();
  const pdf = await PDFDocument.create({ updateMetadata: false });
  pdf.registerFontkit(fontkit);
  const fonts = {} as Record<FontKey, PDFFont>;
  for (const k of ["regular", "bold", "italic"] as const) fonts[k] = await pdf.embedFont(bytes[k], { subset: true, customName: `NotoSans-${k}` });
  const sets = Object.fromEntries((Object.keys(fonts) as FontKey[]).map((k) => [k, new Set(fonts[k].getCharacterSet())])) as Record<FontKey, Set<number>>;

  const title = input.title ? truncate(flat(input.title), 72) : ideaTitle(input.raw);
  const created = new Date(report.createdAt);
  const stamp = Number.isNaN(created.getTime()) ? new Date(0) : created;
  pdf.setTitle(`Due diligence report: ${title}`);
  pdf.setProducer("myencubetore report-pdf");
  pdf.setCreator("myencubetore");
  pdf.setCreationDate(stamp);
  pdf.setModificationDate(stamp);

  const MM = 72 / 25.4;
  const margin = 18 * MM;
  const doc = new Doc(pdf, fonts, { width: 595.28, height: 841.89, margin, top: margin + 16, bottom: margin + 16 });

  /** Replaces characters without a glyph by "?" so drawing can never throw. */
  const clean = (font: FontKey, text: unknown): string => {
    const raw = String(text ?? "");
    const body = Array.from(flat(raw), (ch) => (sets[font].has(ch.codePointAt(0)!) ? ch : "?")).join("");
    // keep one leading/trailing space so adjacent segments stay apart
    return body ? `${/^\s/.test(raw) ? " " : ""}${body}${/\s$/.test(raw) ? " " : ""}` : /\s/.test(raw) ? " " : "";
  };
  const seg = (text: unknown, font: FontKey, size: number, color: Rgb, extra: Partial<Seg> = {}): Seg => ({ text: clean(font, text), font, size, color, ...extra });
  const body = (text: unknown, extra: Partial<Seg> = {}) => seg(text, "regular", 10, C.text, extra);
  const bold = (text: unknown, extra: Partial<Seg> = {}) => seg(text, "bold", 10, C.text, extra);
  const muted = (text: unknown, size = 9, font: FontKey = "regular") => seg(text, font, size, C.muted);

  const W = doc.contentWidth;
  const X = doc.left;
  const bulletIndent = 14;

  /* ---------- derived, never computed: counts, order, numbering ---------- */
  const dims = report.dimensions;
  const dimKeys = new Set(dims.map((d) => d.key));
  const byDim = new Map<string, Finding[]>();
  const other: Finding[] = [];
  for (const f of report.findings) {
    if (f.dimension && dimKeys.has(f.dimension)) (byDim.get(f.dimension) ?? byDim.set(f.dimension, []).get(f.dimension)!).push(f);
    else other.push(f);
  }
  const shown = (list: Finding[] | undefined) => (list ?? []).slice(0, MAX_FINDINGS_PER_DIMENSION);
  const sourceById = new Map<number, Source>();
  for (const s of report.sources) if (!sourceById.has(s.id)) sourceById.set(s.id, s);
  const refOrder: number[] = [];
  const seen = new Set<number>();
  const printed = [...dims.flatMap((d) => shown(byDim.get(d.key))), ...shown(other)];
  for (const f of printed) {
    if (f.grounding.kind !== "cited") continue;
    for (const id of f.grounding.sourceIds) if (sourceById.has(id) && !seen.has(id)) (seen.add(id), refOrder.push(id));
  }
  const ordered: { source: Source; cited: boolean }[] = [
    ...refOrder.map((id) => ({ source: sourceById.get(id)!, cited: true })),
    ...[...sourceById.values()].filter((s) => !seen.has(s.id)).map((source) => ({ source, cited: false })),
  ];
  const refNo = new Map(ordered.map((o, i) => [o.source.id, i + 1]));

  const counts = { cited: 0, profile: 0, estimate: 0 };
  for (const f of report.findings) counts[f.grounding.kind === "cited" ? "cited" : f.grounding.kind === "graph" ? "profile" : "estimate"] += 1;
  const allQuestions = (input.questions ?? []).slice(0, MAX_LIST);
  const openCount = allQuestions.filter((q) => q.status === "open").length;
  const answeredCount = allQuestions.filter((q) => q.status === "answered" || q.status === "accepted").length;

  /* ---------- building blocks ---------- */
  let n = 0;
  const section = (name: string, keepWith = 60): number => {
    n += 1;
    doc.space(24);
    doc.ensure(34 + keepWith);
    doc.draw(doc.wrap([seg(`${n}`, "bold", 15, C.accent), seg("   ", "bold", 15, C.text), seg(name, "bold", 15, C.text)], W), X, { keepTogether: true });
    const top = doc.cursorTop - 1;
    doc.currentPage().drawLine({ start: { x: X, y: top }, end: { x: X + W, y: top }, thickness: 0.75, color: rgb(...C.border) });
    doc.y += 9;
    return n;
  };
  const sub = (label: string, keepWith: number) => {
    doc.space(16);
    doc.ensure(22 + keepWith);
    doc.draw(doc.wrap([seg(label, "bold", 11.5, C.text)], W), X, { keepTogether: true });
    doc.y += 3;
  };
  const blockLines = (lines: Seg[][]) => lines.flatMap((segs) => doc.wrap(segs, W - bulletIndent));
  const bullet = (lines: Seg[][], gap = 6) => {
    const total = blockLines(lines);
    doc.ensure(heightOf(total));
    const page = doc.currentPage();
    const top = doc.cursorTop;
    doc.drawAt(page, [seg("•", "bold", 10, C.accent)], X + 3, top, 20);
    doc.draw(total, X + bulletIndent, { keepTogether: false });
    doc.y += gap;
  };
  const chip = (text: string, fg: Rgb, bg: Rgb, size = 8): Seg => seg(text, "bold", size, fg, { bg, pad: 3.5, nowrap: true });

  /* ---------- title block ---------- */
  doc.draw(doc.wrap([seg("Due diligence report", "bold", 24, C.accent)], W), X);
  doc.draw(doc.wrap([seg(input.title ? truncate(flat(input.title), 200) : truncate(flat(input.raw.split("\n").find((l) => l.trim()) ?? ""), 200) || title, "bold", 13, C.text)], W), X);
  doc.draw(doc.wrap([muted(`Version ${report.version} · ${dateText(report.createdAt)}`, 9.5)], W), X);

  /* ---------- 1 The idea ---------- */
  section("The idea");
  let budget = IDEA_MAX;
  if (input.summary) {
    doc.draw(doc.wrap([body(truncate(flat(input.summary), 400))], W), X);
    doc.y += 6;
    doc.draw(doc.wrap([muted("As submitted:", 9, "bold")], W), X);
    doc.y += 2;
  }
  for (const para of input.raw.split(/\r?\n/).map(flat).filter(Boolean)) {
    if (budget <= 0) break;
    doc.draw(doc.wrap([body(truncate(para, budget))], W), X, { keepTogether: false });
    doc.y += 4;
    budget -= Array.from(para).length;
  }

  /* ---------- 2 At a glance ---------- */
  const rowH = 24;
  const glanceRows = 7;
  // the box cannot be split: the heading needs room for all of it
  section("At a glance", glanceRows * rowH + 24 + 2);
  const rows: Seg[][] = [
    [bold("Verdict", { color: C.muted, size: 9 })],
    [bold("Overall score", { color: C.muted, size: 9 })],
    [bold("Findings", { color: C.muted, size: 9 })],
    [bold("Open questions", { color: C.muted, size: 9 })],
    [bold("Answered", { color: C.muted, size: 9 })],
    [bold("Launch market", { color: C.muted, size: 9 })],
    [bold("Funding", { color: C.muted, size: 9 })],
  ];
  const a = input.assessment;
  const v2 = a.model === 2;
  const gate = a.gate;
  const pair = fmtPair(a.overall, a.gate, 1);
  const basis = `based on ${a.assessed} of ${a.total} dimensions`;
  const tone = a.verdict === "go" ? { fg: C.good, bg: C.goodBg } : a.verdict === "no-go" ? { fg: C.crit, bg: C.critBg } : { fg: C.warn, bg: C.warnBg };
  // Earlier-model reports keep their original wording: gate passed or not, or incomplete.
  const legacyChip = a.verdict === "incomplete" ? chip("Incomplete", C.warn, C.warnBg, 10) : a.verdict === "go" ? chip("Passes the gate", C.good, C.goodBg, 10) : chip("Below the gate", C.crit, C.critBg, 10);
  const accentBar = v2 ? tone.fg : a.verdict === "incomplete" ? C.warn : a.verdict === "go" ? C.good : C.crit;
  const values: Seg[][] = [
    v2 ? [chip(VERDICT_LABEL[a.verdict], tone.fg, tone.bg, 10), muted(`  ·  ${CONFIDENCE_LABEL[a.confidence]} confidence  ·  ${LENS_LABEL[a.lens]}`, 9)] : [legacyChip],
    [seg(`${pair[0]} / 10`, "bold", 15, C.text), body(`  ·  ${basis}`)],
    [
      chip(`${counts.cited} cited`, C.accent, C.accentSoft),
      body("  "),
      chip(`${counts.profile} from your profile`, C.muted, C.surface2),
      body("  "),
      chip(`${counts.estimate} estimate${counts.estimate === 1 ? "" : "s"}`, C.warn, C.warnBg),
    ],
    [bold(String(openCount))],
    [bold(String(answeredCount))],
    [body(marketName(report.scenario.market))],
    [body(FUNDING[report.scenario.funding] ?? report.scenario.funding)],
  ];
  const pad = 12;
  const boxH = rows.length * rowH + 2 * pad;
  doc.ensure(boxH);
  const boxTop = doc.cursorTop;
  const page = doc.currentPage();
  page.drawRectangle({ x: X, y: boxTop - boxH, width: W, height: boxH, color: rgb(...C.surface2), borderColor: rgb(...C.border), borderWidth: 0.75 });
  page.drawRectangle({ x: X, y: boxTop - boxH, width: 3.5, height: boxH, color: rgb(...accentBar) });
  rows.forEach((label, i) => {
    const top = boxTop - pad - i * rowH;
    doc.drawAt(page, label, X + 16, top, 120);
    doc.drawAt(page, values[i]!, X + 130, top, W - 140);
  });
  doc.y += boxH + 2;

  /** A tinted box with a title and bullet items (dealbreakers, evidence needed). */
  const infoBox = (titleText: string, items: Seg[][], fg: Rgb, bg: Rgb) => {
    const inner = W - 28;
    const wrapped = items.map((it) => doc.wrap(it, inner - bulletIndent));
    const itemH = (i: number) => heightOf(wrapped[i]!) + 3;
    let next = 0;
    let first = true;
    doc.space(12);
    while (next < items.length) {
      const title = first ? titleText : `${titleText} (continued)`;
      const headH = heightOf(doc.wrap([seg(title, "bold", 10, fg)], inner));
      const chrome = headH + 18;
      // the rows that fit under the title on this page (at least one: the box then continues on the next page)
      let end = next + 1;
      let h = chrome + itemH(next);
      doc.ensure(h);
      while (end < items.length && h + itemH(end) <= doc.remaining) h += itemH(end++);
      const top = doc.cursorTop;
      const pg = doc.currentPage();
      pg.drawRectangle({ x: X, y: top - h, width: W, height: h, color: rgb(...bg), borderColor: rgb(...C.border), borderWidth: 0.75 });
      pg.drawRectangle({ x: X, y: top - h, width: 3.5, height: h, color: rgb(...fg) });
      let t = top - 9;
      t -= doc.drawBlockAt(pg, [seg(title, "bold", 10, fg)], X + 16, t, inner);
      t -= 3;
      for (let i = next; i < end; i++) {
        doc.drawAt(pg, [seg("•", "bold", 10, fg)], X + 16, t, 20);
        t -= doc.drawBlockAt(pg, items[i]!, X + 16 + bulletIndent, t, inner - bulletIndent) + 3;
      }
      doc.y += h;
      next = end;
      first = false;
      if (next < items.length) doc.newPage();
    }
  };
  if (v2 && a.dealbreakers.length) {
    infoBox("Dealbreakers", dealbreakerTexts(a, report).map((t) => [body(t)]), C.crit, C.critBg);
  }
  if (v2 && a.verdict === "conditional") {
    const conds = conditionTexts(a, report);
    if (conds.length) infoBox("Conditions for Go", conds.map((t) => [body(t)]), C.warn, C.warnBg);
  }
  if (v2 && a.verdict === "needs-evidence") {
    const needed = evidenceNeeded(a, report);
    infoBox("Evidence needed", needed.length ? needed.map((e) => [bold(`${e.label}: `), body(e.need)]) : [[body("Overall confidence is low.")]], C.warn, C.warnBg);
  }

  /* ---------- 3 Thesis ---------- */
  section("Thesis");
  const sentences = flat(report.thesis).split(/(?<=[.!?])\s+/).filter(Boolean);
  if (sentences.length) {
    doc.draw(doc.wrap([seg(sentences[0], "bold", 11.5, C.text)], W), X);
    doc.y += 4;
    for (const s of sentences.slice(1)) bullet([[body(s)]], 4);
  }

  /* ---------- 4 Scores ---------- */
  const baseHeights = dims.map((d) => Math.max(heightOf(doc.wrap([seg(d.label, "bold", 10, C.text)], 175)) + 13, 26) + 8);
  /** Earlier-model reports have no per-dimension detail; model 2 adds the rubric band and the rationale under the row. */
  const detailLines = dims.map((d) => {
    if (!v2 || d.assessed === false) return [];
    const b = bandOf(a, d.key);
    const segs: Seg[][] = [];
    if (b) segs.push([seg(`Band ${b.index} of 5, ${b.band.name}`, "bold", 8.5, C.text), muted(`: ${b.band.summary}`, 8.5)]);
    if (d.rationale) segs.push([seg("Why: ", "bold", 9, C.text), seg(d.rationale, "regular", 9, C.text)]);
    if (d.wouldChange) segs.push([muted(`Would change with: ${d.wouldChange}`, 8.5)]);
    return segs.flatMap((sg) => doc.wrap(sg, W - 12));
  });
  const rowHeights = baseHeights.map((h, i) => h + (detailLines[i]!.length ? heightOf(detailLines[i]!) + 4 : 0));
  // heading + table header + the first row; the table then flows over pages with its header repeated
  section("Scores", 18 + (rowHeights[0] ?? 26) + 4);
  const barW = 150;
  const gateX = (gate / 10) * barW;
  const colLabel = X;
  const colOwner = X + 190;
  const colBar = X + 300;
  const colScore = X + W;
  const header = (page: ReturnType<Doc["currentPage"]>, top: number) => {
    page.drawRectangle({ x: X, y: top - 18, width: W, height: 18, color: rgb(...C.surface2) });
    doc.drawAt(page, [muted("DIMENSION", 8, "bold")], colLabel + 6, top - 2);
    doc.drawAt(page, [muted("OWNER", 8, "bold")], colOwner, top - 2);
    doc.drawAt(page, [muted(`SCORE (gate ${pair[1]})`, 8, "bold")], colBar, top - 2);
    doc.drawAt(page, [muted("OUT OF 10", 8, "bold")], colScore - 6, top - 2, Infinity, "right");
  };
  doc.ensure(18 + 40);
  header(doc.currentPage(), doc.cursorTop);
  doc.y += 18;
  for (const d of dims) {
    const x = dimensionOf(a, d.key);
    const meta = v2 && x ? `weight ${shareText(x.weightShare)} · ${CONFIDENCE_LABEL[x.confidence].toLowerCase()} confidence${d.manual ? " · set manually" : ""}` : `weight ${d.weight}${d.manual ? " · set manually" : ""}`;
    const di = dims.indexOf(d);
    const rh = rowHeights[di]!;
    const rh0 = baseHeights[di]!;
    if (doc.remaining < rh) {
      doc.newPage();
      header(doc.currentPage(), doc.cursorTop);
      doc.y += 18;
    }
    const pg = doc.currentPage();
    const top = doc.cursorTop - 4;
    const used = doc.drawBlockAt(pg, [seg(d.label, "bold", 10, C.text)], colLabel + 6, top, 175);
    doc.drawAt(pg, [muted(meta, 8)], colLabel + 6, top - used - 1);
    const mid = top - (rh0 - 8) / 2 + 0;
    doc.drawAt(pg, [seg(personaName(d.owner), "regular", 9.5, C.muted)], colOwner, top - 1, 100);
    const barY = mid - 4;
    if (d.assessed === false) {
      doc.drawAt(pg, [muted("Not assessed", 10, "italic")], colBar, mid + 8, Infinity);
    } else {
      pg.drawRectangle({ x: colBar, y: barY, width: barW, height: 8, color: rgb(...C.border) });
      pg.drawRectangle({ x: colBar, y: barY, width: Math.max(0, Math.min(barW, (d.score / 10) * barW)), height: 8, color: rgb(...C.accent) });
      pg.drawRectangle({ x: colBar + gateX - 0.75, y: barY - 3, width: 1.5, height: 14, color: rgb(...C.text) });
      doc.drawAt(pg, [seg(d.score.toFixed(1), "bold", 11, C.text)], colScore - 6, mid + 8, Infinity, "right");
    }
    if (detailLines[di]!.length) {
      let dt = doc.cursorTop - rh0 + 2;
      for (const line of detailLines[di]!) {
        doc.drawAt(pg, line.items.map((it) => ({ ...it.seg, text: it.text })), X + 6, dt);
        dt -= line.height;
      }
    }
    pg.drawLine({ start: { x: X, y: doc.cursorTop - rh }, end: { x: X + W, y: doc.cursorTop - rh }, thickness: 0.5, color: rgb(...C.border) });
    doc.y += rh;
  }
  if (!dims.length) doc.draw(doc.wrap([muted("No dimensions scored.", 10)], W), X);
  doc.y += 2;
  doc.draw(doc.wrap([muted("The tick on each bar marks the gate.", 8.5)], W), X);

  /* ---------- 5 Findings ---------- */
  const findingBlock = (f: Finding): Seg[][] => {
    const { lead, rest } = splitLead(flat(f.text));
    const main: Seg[] = lead ? [bold(lead), body(rest)] : [body(rest)];
    const g = f.grounding;
    const who = muted(`   ·   ${personaName(f.persona)}`, 8.5);
    if (g.kind === "cited") {
      const ids = g.sourceIds.slice(0, MAX_REFS);
      const tail: Seg[] = [chip("Cited", C.accent, C.accentSoft), body(" "), seg(ids.map((id) => `[${refNo.get(id) ?? "?"}]`).join(""), "bold", 8, C.accent, { rise: 2.5 })];
      if (g.sourceIds.length > MAX_REFS) tail.push(muted(` +${g.sourceIds.length - MAX_REFS} more`, 8));
      return [main, [...tail, who]];
    }
    if (g.kind === "graph") return [main, [chip("From your profile", C.muted, C.surface2), who]];
    return [main, [chip("Estimate", C.warn, C.warnBg), who], [seg("Method: ", "bold", 9, C.text), seg(g.method, "regular", 9, C.text)]];
  };
  const findingList = (list: Finding[], total: number) => {
    for (const f of list) bullet(findingBlock(f), 8);
    if (total > list.length) doc.draw(doc.wrap([muted(`…and ${total - list.length} more`, 9.5, "italic")], W), X);
  };
  const firstHeight = (list: Finding[]) => (list[0] ? heightOf(blockLines(findingBlock(list[0]))) : 20);
  // heading + the first sub-heading + the first finding
  const firstList = dims.length ? shown(byDim.get(dims[0]!.key)) : shown(other);
  const findingsNo = section("Findings by dimension", 16 + 22 + 3 + firstHeight(firstList));
  dims.forEach((d, i) => {
    const all = byDim.get(d.key) ?? [];
    const list = shown(all);
    sub(`${findingsNo}.${i + 1} ${d.label} · ${d.assessed === false ? "Not assessed" : d.score.toFixed(1)}`, firstHeight(list));
    if (!list.length) bullet([[muted("No findings recorded.", 10, "italic")]]);
    else findingList(list, all.length);
  });
  if (other.length) {
    sub(`${findingsNo}.${dims.length + 1} Other findings`, firstHeight(shown(other)));
    findingList(shown(other), other.length);
  }
  if (!report.findings.length && !dims.length) doc.draw(doc.wrap([muted("No findings recorded.", 10, "italic")], W), X);

  /* ---------- 6 Assumptions ---------- */
  const assumptions = report.assumptions.slice(0, MAX_LIST);
  const firstAssumption = assumptions[0];
  section("Assumptions", firstAssumption ? heightOf(blockLines([[bold(`${firstAssumption.id}  `), body(firstAssumption.text)], [body("x")]])) + 8 : 24);
  if (!assumptions.length) doc.draw(doc.wrap([muted("No assumptions recorded.", 10, "italic")], W), X);
  for (const a of assumptions) {
    const tested = a.testedBy?.length ? [muted(`   ·   Tested by ${a.testedBy.map(personaName).join(", ")}`, 8.5)] : [];
    bullet([[bold(`${a.id}  `, { color: C.accent }), body(a.text)], [chip(STATUS[a.status] ?? a.status, C.text, C.surface2), ...tested]], 8);
  }
  if (report.assumptions.length > assumptions.length) doc.draw(doc.wrap([muted(`…and ${report.assumptions.length - assumptions.length} more`, 9.5, "italic")], W), X);

  /* ---------- 7 Questions and answers ---------- */
  if (allQuestions.length) {
    section("Questions and answers", 16 + 22 + 50 + (allQuestions[0]?.answer ? 40 : 0));
    const QSTATUS: Record<string, [string, Rgb, Rgb]> = {
      open: ["Open", C.warn, C.warnBg],
      accepted: ["Accepted", C.accent, C.accentSoft],
      answered: ["Answered", C.muted, C.surface2],
      rejected: ["Rejected", C.crit, C.critBg],
    };
    const groups: [string, string[]][] = [
      ["Open", ["open"]],
      ["Answered or accepted", ["answered", "accepted"]],
      ["Rejected", ["rejected"]],
    ];
    for (const [name, statuses] of groups) {
      const list = allQuestions.filter((q) => statuses.includes(q.status));
      if (!list.length) continue;
      const first = list[0]!;
      sub(`${name} (${list.length})`, 50 + (first.answer ? 40 : 0));
      for (const q of list) {
        const [label, fg, bg] = QSTATUS[q.status] ?? [q.status, C.muted, C.surface2];
        const head: Seg[][] = [
          [body(q.question)],
          [chip(label, fg, bg), muted(`   ·   Asked by ${personaName(q.by)}${q.dimension ? ` · ${dims.find((d) => d.key === q.dimension)?.label ?? q.dimension}` : ""}`, 8.5)],
          ...(q.why ? [[seg("Why it matters: ", "bold", 9, C.text), seg(q.why, "regular", 9, C.text)]] : []),
        ];
        const headLines = blockLines(head);
        const ans = q.answer;
        const ansIndent = bulletIndent + 12;
        const ansSegs: Seg[][] = ans
          ? [
              [seg(`Founder's answer${ans.answeredAt ? ` · ${dateText(ans.answeredAt)}` : ""}`, "bold", 8.5, C.muted)],
              ...answerParas(ans.answer).map((t) => [body(t, { size: 9.5 })]),
              ...(ans.verdict ? [[seg(`Evaluator: ${ans.verdict.verdict}`, "bold", 9, C.text), seg(ans.verdict.summary ? ` — ${ans.verdict.summary}` : "", "regular", 9, C.text)]] : []),
            ]
          : [];
        // keep the question with the start of its answer
        const ansLines = ansSegs.flatMap((l) => doc.wrap(l, W - ansIndent - 8));
        doc.ensure(heightOf(headLines) + Math.min(heightOf(ansLines), 60));
        const pg = doc.currentPage();
        const top = doc.cursorTop;
        doc.drawAt(pg, [seg("•", "bold", 10, C.accent)], X + 3, top, 20);
        doc.draw(headLines, X + bulletIndent, { keepTogether: false });
        if (ansLines.length) {
          doc.y += 3;
          const startPage = doc.currentPage();
          const barTop = doc.cursorTop;
          doc.draw(ansLines, X + ansIndent + 8, { keepTogether: false });
          if (doc.currentPage() === startPage) startPage.drawLine({ start: { x: X + ansIndent, y: barTop }, end: { x: X + ansIndent, y: doc.cursorTop }, thickness: 1.5, color: rgb(...C.border) });
        }
        doc.y += 8;
      }
    }
  }

  /* ---------- Sources ---------- */
  section("Sources", 90);
  const listed = ordered.slice(0, MAX_SOURCES);
  if (!listed.length) doc.draw(doc.wrap([muted("No sources recorded.", 10, "italic")], W), X);
  let uncitedShown = false;
  listed.forEach(({ source: s, cited }, i) => {
    if (!cited && !uncitedShown) {
      uncitedShown = true;
      doc.space(8);
      doc.ensure(60);
      doc.draw(doc.wrap([muted("Listed in the report but not cited by any finding", 9, "bold")], W), X);
      doc.y += 4;
    }
    const link = safeLink(s.url);
    const dom = domainOf(s.url);
    const where = [flat(s.publisher), dom && dom !== flat(s.publisher).toLowerCase() ? dom : "", kindLabel(flat(s.kind)), s.retrievedAt ? `Accessed ${dateText(s.retrievedAt)}` : ""].filter(Boolean).join("  ·  ");
    const lines: Seg[][] = [
      [bold(s.title || "Untitled source")],
      ...(where ? [[muted(where, 9)]] : []),
      [seg(link.text || "(no URL)", "regular", 9, link.href ? C.accent : C.muted, { ...(link.href ? { link: link.href, underline: true } : {}) })],
      ...(s.quote ? [[seg(`“${truncate(flat(s.quote), QUOTE_MAX)}”`, "italic", 9, C.text)]] : []),
    ];
    // the number hangs in the margin; the title and everything under it share one indent
    const wrapped = lines.flatMap((l) => doc.wrap(l, W - 28));
    doc.ensure(heightOf(wrapped) + 8);
    const pg = doc.currentPage();
    const top = doc.cursorTop;
    doc.drawAt(pg, [seg(`[${i + 1}]`, "bold", 10, C.accent)], X, top, 28);
    doc.draw(wrapped, X + 28, { keepTogether: false });
    doc.y += 8;
  });
  if (ordered.length > listed.length) doc.draw(doc.wrap([muted(`…and ${ordered.length - listed.length} more`, 9.5, "italic")], W), X);

  /* ---------- header and footer on every page ---------- */
  const total = doc.pages.length;
  const headerLeft = seg("Due diligence report", "bold", 8.5, C.accent);
  const headerRight = seg(`Version ${report.version} · ${dateText(report.createdAt)}`, "regular", 8.5, C.muted);
  const rightW = wrapSegments([headerRight], Infinity, doc.measure)[0]!.width;
  const leftW = wrapSegments([headerLeft], Infinity, doc.measure)[0]!.width;
  const titleRoom = W - leftW - rightW - 28;
  let shownTitle = title;
  while (shownTitle.length > 1 && wrapSegments([seg(shownTitle, "regular", 8.5, C.muted)], Infinity, doc.measure)[0]!.width > titleRoom) shownTitle = `${truncate(shownTitle, Array.from(shownTitle).length - 2)}`;
  doc.pages.forEach((pg, i) => {
    const hTop = doc.geo.height - margin + 2;
    doc.drawAt(pg, [headerLeft], X, hTop);
    doc.drawAt(pg, [seg(shownTitle, "regular", 8.5, C.muted)], X + leftW + 14, hTop);
    doc.drawAt(pg, [headerRight], X + W, hTop, Infinity, "right");
    pg.drawLine({ start: { x: X, y: hTop - 16 }, end: { x: X + W, y: hTop - 16 }, thickness: 0.5, color: rgb(...C.border) });
    const fTop = margin - 2;
    pg.drawLine({ start: { x: X, y: fTop + 2 }, end: { x: X + W, y: fTop + 2 }, thickness: 0.5, color: rgb(...C.border) });
    doc.drawAt(pg, [muted(`Page ${i + 1} of ${total}`, 8.5)], X, fTop - 2);
    doc.drawAt(pg, [muted("Generated by myencubetore", 8.5)], X + W, fTop - 2, Infinity, "right");
  });

  return pdf.save({ useObjectStreams: false });
}
