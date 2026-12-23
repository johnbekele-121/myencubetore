import type { BuildPlan, LaunchBundle, PrototypeSpec, Question, Report } from "@mye/contracts";
import type { ArtifactBasis } from "./stage-repo.js";
import { DEFAULT_GATE } from "./types.js";
import { assertBundlePath } from "./zip.js";

/**
 * Deterministic launch bundle: markdown documents and a minimal repo scaffold built from stored data.
 * No model call. All idea, report and model text is untrusted: it only ever reaches the output through
 * `esc` (inline text) or `code` (code spans), so it cannot form HTML, links, images, headings or fences.
 */

export interface BundleInput {
  ideaId: string;
  raw: string;
  report: Report;
  overall: number;
  passesGate: boolean;
  verdict?: string;
  assessed?: number;
  total?: number;
  prototype: PrototypeSpec;
  plan: BuildPlan;
  /** Versions the stored prototype and plan were generated from, and the latest versions now. */
  prototypeBasis?: ArtifactBasis;
  planBasis?: ArtifactBasis;
  latestPrototypeVersion?: number;
  latestReportVersion?: number;
  questions: readonly Question[];
}

export interface BundleFile {
  path: string;
  content: string;
}

/** Neutralises markup in untrusted inline text: one line, HTML and Markdown punctuation escaped. */
export function esc(text: unknown): string {
  const flat = String(text ?? "")
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const escaped = flat
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[\\`*_[\]()#|!~{}]/g, (c) => `\\${c}`)
    // GFM extended autolinks (http://, https://, www., user@host): a zero-width space stops them matching
    .replace(/:\/\//g, "://\u200b")
    .replace(/\bwww\./gi, (m) => `${m.slice(0, 3)}\u200b.`)
    .replace(/@/g, "\u200b@");
  // a leading list/heading/setext marker would start a block: escape its first character
  return escaped.replace(/^([-+=]|\d+(?=[.)]))/, (m) => (/^\d/.test(m) ? `${m}\u200b` : `\\${m}`));
}

/** Untrusted text in a code span (delimiter longer than any backtick run inside). */
export function code(text: unknown): string {
  const flat = String(text ?? "").replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  const runs = flat.match(/`+/g) ?? [];
  const fence = "`".repeat(Math.max(0, ...runs.map((r) => r.length)) + 1);
  const pad = flat.startsWith("`") || flat.endsWith("`") ? " " : "";
  return `${fence}${pad}${flat}${pad}${fence}`;
}

const list = (items: readonly string[]) => (items.length ? items.map((i) => `- ${i}`).join("\n") : "_None._");

function readme(i: BundleInput): string {
  return [
    `# ${esc(i.ideaId)}`,
    "",
    "## Idea",
    "",
    esc(i.raw),
    "",
    "## Thesis",
    "",
    esc(i.report.thesis),
    "",
    "## Scenario",
    "",
    `- Market: ${esc(i.report.scenario.market)}`,
    `- Funding: ${esc(i.report.scenario.funding)}`,
    "",
    "## Verdict",
    "",
    `- Overall score: ${esc(i.overall)}`,
    `- Gate (${esc(i.report.gate ?? DEFAULT_GATE)}): ${i.passesGate ? "passed" : "not passed"}`,
    `- Report version: ${esc(i.report.version)}`,
    "",
    "## Contents",
    "",
    "- `docs/report.md`: dimension scores and findings with grounding",
    "- `docs/prototype.md`: prototype features and screens",
    "- `docs/build-plan.md`: phases, stack, staffing, finance",
    "- `docs/assumptions.md`: assumptions and their status",
    "- `docs/questions.md`: open questions",
    "- `src/README.md`: where the code goes",
    "",
  ].join("\n");
}

function grounding(r: Report, f: Report["findings"][number]): string {
  const g = f.grounding;
  if (g.kind === "cited") {
    const parts = g.sourceIds.map((id) => {
      const s = r.sources.find((x) => x.id === id);
      return s ? `[${esc(id)}] ${esc(s.title)}, ${esc(s.publisher)} (${code(s.url)})` : `[${esc(id)}]`;
    });
    return `cited: ${parts.join("; ")}`;
  }
  if (g.kind === "graph") return `graph: ${g.nodeIds.map(code).join(", ")}`;
  return `estimate: ${esc(g.method)}`;
}

function reportDoc(i: BundleInput): string {
  const r = i.report;
  const dims = r.dimensions.map((d) => `| ${esc(d.label)} | ${d.assessed === false ? "Not assessed" : esc(d.score)} | ${esc(d.weight)} | ${esc(d.owner)} |`);
  const findings = r.findings.map((f) => `- ${code(f.id)} (${esc(f.persona)}${f.dimension ? `, ${esc(f.dimension)}` : ""}): ${esc(f.text)}\n  - Grounding: ${grounding(r, f)}`);
  return [
    "# Due-diligence report",
    "",
    `Overall score ${esc(i.overall)}; gate ${esc(r.gate ?? DEFAULT_GATE)} ${i.passesGate ? "passed" : "not passed"}.`,
    "",
    "## Dimensions",
    "",
    "| Dimension | Score | Weight | Owner |",
    "| --- | --- | --- | --- |",
    ...dims,
    "",
    "## Findings",
    "",
    list(findings),
    "",
    "## Sources",
    "",
    list(r.sources.map((s) => `[${esc(s.id)}] ${esc(s.title)}, ${esc(s.publisher)} (${code(s.url)})`)),
    "",
  ].join("\n");
}

const ver = (n: number | undefined) => (n === undefined ? "unknown" : `v${n}`);

/** "Generated from ..." line plus a warning for each input that has moved on since. Numbers are printed, never computed. */
function provenance(label: string, basis: ArtifactBasis | undefined, latest: { prototype?: number | undefined; report?: number | undefined }, uses: { prototype: boolean }): string[] {
  const parts = [...(uses.prototype ? [`prototype ${ver(basis?.prototypeVersion)}`] : []), `report ${ver(basis?.reportVersion)}`];
  const lines = ["", `_${label} generated from ${parts.join(" / ")}._`];
  const newer = (a: number | undefined, b: number | undefined) => a !== undefined && b !== undefined && a !== b;
  if (uses.prototype && newer(latest.prototype, basis?.prototypeVersion)) lines.push("", `> Warning: the latest prototype is ${ver(latest.prototype)}, newer than the one this was generated from.`);
  if (newer(latest.report, basis?.reportVersion)) lines.push("", `> Warning: the latest report is ${ver(latest.report)}, newer than the one this was generated from.`);
  return lines;
}

function prototypeDoc(p: PrototypeSpec, i: BundleInput): string {
  return [
    "# Prototype",
    ...provenance("Prototype", i.prototypeBasis, { report: i.latestReportVersion }, { prototype: false }),
    "",
    esc(p.summary),
    "",
    "## Features",
    "",
    list(p.features.map((f) => `${code(f.id)} **${esc(f.title)}** (${esc(f.priority)}): ${esc(f.description)}`)),
    "",
    "## Screens",
    "",
    ...p.screens.flatMap((s) => [`### ${code(s.id)} ${esc(s.name)}`, "", esc(s.purpose), "", list(s.elements.map(esc)), ""]),
  ].join("\n");
}

function planDoc(p: BuildPlan, i: BundleInput): string {
  const finance = p.finance ? ["", "## Finance", "", "Finance engine output for the generated plan.", "", "```json", JSON.stringify(p.finance, null, 2).replace(/```/g, "'''"), "```"] : [];
  return [
    "# Build plan",
    ...provenance("Plan", i.planBasis, { prototype: i.latestPrototypeVersion, report: i.latestReportVersion }, { prototype: true }),
    "",
    "## Phases",
    "",
    ...p.phases.flatMap((ph) => [`### ${code(ph.id)} ${esc(ph.name)} (${esc(ph.weeks)} weeks)`, "", esc(ph.goal), "", list(ph.deliverables.map(esc)), ""]),
    "## Stack",
    "",
    "| Layer | Choice | Why |",
    "| --- | --- | --- |",
    ...p.stack.map((s) => `| ${esc(s.layer)} | ${esc(s.choice)} | ${esc(s.why)} |`),
    "",
    "## Staffing",
    "",
    "| Role | Count | Source |",
    "| --- | --- | --- |",
    ...p.staffing.map((s) => `| ${esc(s.role)} | ${esc(s.count)} | ${esc(s.source)} |`),
    ...finance,
    "",
  ].join("\n");
}

function assumptionsDoc(r: Report): string {
  return ["# Assumptions", "", list(r.assumptions.map((a) => `${code(a.id)} [${esc(a.status)}]: ${esc(a.text)}`)), ""].join("\n");
}

function questionsDoc(qs: readonly Question[]): string {
  const open = qs.filter((q) => q.status !== "accepted");
  return [
    "# Open questions",
    "",
    list(open.map((q) => `[${esc(q.status)}] ${esc(q.question)} (asked by ${esc(q.by)}, ${esc(q.dimension)}). Why: ${esc(q.why)}`)),
    "",
  ].join("\n");
}

const GITIGNORE = ["node_modules/", ".venv/", "__pycache__/", "dist/", "build/", ".env", ".env.*", ".DS_Store", ""].join("\n");

const LICENSE_NOTE = [
  "No license has been chosen for this project yet.",
  "Pick one (for example MIT or Apache-2.0) and replace this file with its full text before publishing.",
  "",
].join("\n");

const SRC_README = ["# src", "", "Application code goes here. Start from `docs/build-plan.md` and `docs/prototype.md`.", ""].join("\n");

/** Fixed file set, fixed order. Every path is checked against the LaunchBundle path pattern. */
export function buildBundleFiles(i: BundleInput): BundleFile[] {
  const files: BundleFile[] = [
    { path: "README.md", content: readme(i) },
    { path: "docs/report.md", content: reportDoc(i) },
    { path: "docs/prototype.md", content: prototypeDoc(i.prototype, i) },
    { path: "docs/build-plan.md", content: planDoc(i.plan, i) },
    { path: "docs/assumptions.md", content: assumptionsDoc(i.report) },
    { path: "docs/questions.md", content: questionsDoc(i.questions) },
    { path: ".gitignore", content: GITIGNORE },
    { path: "LICENSE", content: LICENSE_NOTE },
    { path: "src/README.md", content: SRC_README },
  ];
  files.forEach((f) => assertBundlePath(f.path));
  return files;
}

/** One concatenated markdown document of the `.md` files. */
export function concatMarkdown(files: readonly BundleFile[]): string {
  return files
    .filter((f) => f.path.endsWith(".md"))
    .map((f) => `## File: ${code(f.path)}\n\n${f.content.replace(/^# /gm, "### ")}`)
    .join("\n\n---\n\n");
}

export function manifest(ideaId: string, createdAt: string, format: LaunchBundle["format"], files: readonly { path: string; bytes: number }[]): LaunchBundle {
  return { ideaId, createdAt, files: files.map((f) => ({ path: f.path, bytes: f.bytes })), format };
}
