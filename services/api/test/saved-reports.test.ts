import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync, inflateRawSync } from "node:zlib";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { LaunchBundle, Question, Report, ReportDiff, ReportPatch, VersionSummary } from "@mye/contracts";
import { createApp } from "../src/app.js";
import { migrate, MIGRATIONS } from "../src/db/migrations.js";
import { defaultEngine } from "../src/engine.js";
import { SqliteRepo } from "../src/repo-sqlite.js";
import { SqliteStageRepo } from "../src/stage-repo.js";
import fixture from "./saved-reports/pre-run.json" with { type: "json" };
import { extract } from "./pdf-text.js";

/**
 * Reports saved before the re-score work must still load and export.
 *
 * test/saved-reports/pre-run.json holds the rows that origin/main @ 6cc22ac wrote with its own writers (made-up ideas):
 * two reports without `scoringModel` (without and with `dimensions[].assessed`) and one scoring-model-2 report built
 * through main's routes. `report_json` is the exact string that was gzipped into `versions.report_gz`. Never regenerate
 * it with newer code: it stands for data that is already on disk.
 */

const PRE_RUN_MIGRATIONS = 8;
const TOKEN = "fake-token-0000000000000000000000000000";
const H = { authorization: `Bearer ${TOKEN}`, "x-mye-user": "u1" };

type Row = Record<string, string | number | null>;
const insert = (db: Database.Database, table: string, row: Row) =>
  db
    .prepare(
      `INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row)
        .map(() => "?")
        .join(", ")})`,
    )
    .run(...Object.values(row));

const saved = fixture.versions.map(({ report_json, ...row }) => ({
  ideaId: row.idea_id,
  version: row.version,
  row: { ...row, report_gz: gzipSync(report_json) },
  report: JSON.parse(report_json) as Report,
  summary: JSON.parse(row.summary_json) as VersionSummary,
  patch: fixture.patches
    .filter((p) => p.idea_id === row.idea_id && p.version === row.version)
    .map((p) => JSON.parse(p.patch_json) as ReportPatch)[0],
}));
const ideaIds = fixture.ideas.map((i) => i.id);
const versionsOf = (id: string) => saved.filter((v) => v.ideaId === id);
const latestOf = (id: string) => versionsOf(id).at(-1)!;
const questionsOf = (id: string) => fixture.questions.filter((q) => q.idea_id === id);

const dir = mkdtempSync(join(tmpdir(), "mye-saved-"));
const file = join(dir, "pre-run.db");
let repo: SqliteRepo;
let app: ReturnType<typeof createApp>;

beforeAll(() => {
  // The database as the old code left it: only its migrations, then its rows.
  const old = new Database(file);
  migrate(old, MIGRATIONS.slice(0, PRE_RUN_MIGRATIONS));
  for (const row of fixture.ideas) insert(old, "ideas", row);
  for (const v of saved) insert(old, "versions", v.row as unknown as Row);
  for (const row of fixture.patches) insert(old, "patches", row);
  for (const row of fixture.questions) insert(old, "questions", row);
  for (const row of fixture.stage_artifacts) insert(old, "stage_artifacts", row);
  old.close();

  repo = new SqliteRepo(file); // upgrades on open
  app = createApp({
    repo,
    engine: defaultEngine(),
    internalToken: TOKEN,
    newId: () => "unused",
    qa: repo.qa,
    stages: new SqliteStageRepo(repo.db),
  });
});
afterAll(() => {
  repo.close();
  rmSync(dir, { recursive: true, force: true });
});

const get = async (path: string): Promise<Response> => {
  const res = await app.request(`/v1${path}`, { headers: H });
  expect(res.status, `GET ${path}`).toBe(200);
  return res;
};
const json = async <T>(path: string) => (await (await get(path)).json()) as T;
const squash = (s: string) => s.replace(/\s+/g, "");

/** The entries of a zip written by src/zip.ts (stored or deflated). */
function unzip(b: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  for (let at = 0; b.readUInt32LE(at) === 0x04034b50;) {
    const size = b.readUInt32LE(at + 18);
    const nameEnd = at + 30 + b.readUInt16LE(at + 26);
    const start = nameEnd + b.readUInt16LE(at + 28);
    const body = b.subarray(start, start + size);
    out.set(
      b.toString("utf8", at + 30, nameEnd),
      (b.readUInt16LE(at + 8) === 8 ? inflateRawSync(body) : body).toString("utf8"),
    );
    at = start + size;
  }
  return out;
}

describe("reports saved before this run", { timeout: 60_000 }, () => {
  it("the fixture covers the pre-run shapes", () => {
    expect(fixture.migrations).toBe(PRE_RUN_MIGRATIONS);
    expect(ideaIds).toEqual(["legacy-flat", "legacy-assessed", "cargobike"]);
    expect(latestOf("legacy-flat").report.scoringModel).toBeUndefined();
    expect(latestOf("legacy-flat").report.dimensions.every((d) => d.assessed === undefined)).toBe(true);
    expect(latestOf("legacy-assessed").report.scoringModel).toBeUndefined();
    expect(latestOf("legacy-assessed").report.dimensions.some((d) => d.assessed === false)).toBe(true);
    expect(latestOf("cargobike").report.scoringModel).toBe(2);
    expect(latestOf("cargobike").report.findings.some((f) => f.answer !== undefined)).toBe(true);
    for (const id of ideaIds) {
      const r = latestOf(id).report;
      expect(Math.min(r.findings.length, r.sources.length, questionsOf(id).length)).toBeGreaterThan(0);
    }
    expect(JSON.stringify(fixture)).not.toMatch(/rescore/i);
    expect(JSON.stringify(fixture)).not.toMatch(/fitRequirements/);
  });

  it("the database upgrades and keeps the stored bytes", () => {
    const applied = repo.db.prepare("SELECT count(*) AS n FROM schema_migrations").get() as { n: number };
    expect(applied.n).toBe(MIGRATIONS.length);
    const stored = repo.db
      .prepare("SELECT idea_id, version, report_gz, summary_json, created_at FROM versions ORDER BY rowid")
      .all();
    expect(stored).toEqual(saved.map((v) => v.row));
  });

  it("the SQLite repo loads every version, question and stage artefact", async () => {
    for (const v of saved) {
      expect(await repo.getVersion(v.ideaId, v.version)).toEqual({
        report: v.report,
        summary: v.summary,
        ...(v.patch ? { patch: v.patch } : {}),
      });
    }
    for (const q of fixture.questions) {
      const loaded = repo.qa.getQuestion(q.idea_id, q.id)!;
      expect(loaded).toMatchObject({
        question: q.question,
        status: q.status,
        rubric: JSON.parse(q.rubric_json) as string[],
      });
      expect(loaded.answer).toEqual(q.answer_json ? (JSON.parse(q.answer_json) as unknown) : undefined);
      expect(loaded.rescore).toBeUndefined();
      expect(repo.qa.attempts(q.idea_id, q.id)).toBe(q.attempts);
    }
    const stages = new SqliteStageRepo(repo.db);
    for (const a of fixture.stage_artifacts)
      expect(stages.latest(a.idea_id, a.kind as "prototype" | "plan")?.json).toEqual(JSON.parse(a.json));
  });

  it.each(ideaIds)("%s loads through the API", async (id) => {
    const versions = versionsOf(id);
    const list = await json<VersionSummary[]>(`/reports/${id}/versions`);
    expect(list).toHaveLength(versions.length);
    for (const [i, v] of versions.entries()) {
      const { assessment: _omit, ...lean } = v.summary;
      expect(list[i]).toMatchObject(lean);
      const body = await json<{ report: Report; summary: VersionSummary }>(
        `/reports/${id}/versions/${v.version}`,
      );
      expect(body.report).toEqual(v.report);
      expect(body.summary).toMatchObject(v.summary as unknown as Record<string, unknown>);
    }
    const latest = latestOf(id);
    expect((await json<{ report: Report }>(`/reports/${id}/versions/latest`)).report).toEqual(latest.report);
    expect(await json(`/ideas/${id}`)).toMatchObject({ currentVersion: latest.version });

    const diff = await json<ReportDiff>(`/reports/${id}/diff?from=1&to=${latest.version}`);
    const first = new Set(versions[0]!.report.findings.map((f) => f.id));
    expect(diff.findingsAdded).toEqual(latest.report.findings.filter((f) => !first.has(f.id)));

    const { questions } = await json<{ questions: Question[] }>(`/ideas/${id}/questions`);
    expect(questions.map((q) => [q.id, q.question, q.status])).toEqual(
      questionsOf(id).map((q) => [q.id, q.question, q.status]),
    );
    expect(questions.every((q) => q.rescore === undefined)).toBe(true);
    await get(`/ideas/${id}/stage`);
  });

  it.each(ideaIds)("%s exports as PDF, latest and first version", async (id) => {
    for (const v of [latestOf(id), versionsOf(id)[0]!]) {
      const res = await get(`/ideas/${id}/report.pdf?version=${v.version}`);
      expect(res.headers.get("content-type")).toBe("application/pdf");
      const pdf = await extract(new Uint8Array(await res.arrayBuffer()));
      const text = squash(pdf.pages.join(" "));
      for (const d of v.report.dimensions) expect(text).toContain(squash(d.label));
      for (const f of v.report.findings) expect(text).toContain(squash(f.text));
      for (const s of v.report.sources) {
        expect(text).toContain(squash(s.title));
        expect(pdf.links).toContain(s.url);
      }
      for (const a of v.report.assumptions) expect(text).toContain(squash(a.text));
    }
  });

  it.each(ideaIds)("%s exports as a launch bundle (manifest, markdown, zip)", async (id) => {
    const { report } = latestOf(id);
    const zipped = unzip(
      Buffer.from(await (await get(`/ideas/${id}/launch/export?format=zip`)).arrayBuffer()),
    );
    const manifest = await json<LaunchBundle>(`/ideas/${id}/launch?format=zip`);
    expect(manifest.files.map((f) => f.path)).toEqual([...zipped.keys()]);
    const markdown = await (await get(`/ideas/${id}/launch/export?format=markdown`)).text();

    // The bundle escapes markdown punctuation; compare without the escapes.
    const plain = (s: string) => s.replace(/\u200b/g, "").replace(/\\(?=[^A-Za-z0-9])/g, "");
    for (const doc of [plain(zipped.get("docs/report.md")!), plain(markdown)]) {
      for (const d of report.dimensions)
        expect(doc).toContain(`| ${d.label} | ${d.assessed === false ? "Not assessed" : d.score} |`);
      for (const f of report.findings) expect(doc).toContain(f.text);
      for (const s of report.sources) {
        expect(doc).toContain(s.title);
        expect(doc).toContain(s.url);
      }
    }
    for (const a of report.assumptions) expect(plain(markdown)).toContain(a.text);
    for (const q of questionsOf(id).filter((x) => x.status !== "accepted"))
      expect(plain(markdown)).toContain(q.question);
    for (const a of fixture.stage_artifacts.filter((x) => x.idea_id === id && x.kind === "prototype")) {
      expect(plain(markdown)).toContain((JSON.parse(a.json) as { summary: string }).summary);
    }
  });

  it("reading and exporting wrote nothing", () => {
    const rows = repo.db.prepare("SELECT report_gz FROM versions ORDER BY rowid").all() as {
      report_gz: Buffer;
    }[];
    expect(rows.map((r) => gunzipSync(r.report_gz).toString("utf8"))).toEqual(
      fixture.versions.map((v) => v.report_json),
    );
  });

  it.each(ideaIds)("%s takes fit requirements on top of the stored report and round-trips them", async (id) => {
    const before = latestOf(id);
    const fitRequirements: Report["fitRequirements"] = [
      { capability: "b2b_sales", level: "proven", critical: true, reason: "Sells to shops" },
      { capability: "ops", level: "strong", critical: false, reason: "Runs the pilot" },
      { capability: "legal", level: "working", critical: false, reason: "Rental terms" },
    ];
    const patch: ReportPatch = {
      ideaId: id,
      baseVersion: before.version,
      author: { kind: "persona", id: "intake" },
      reason: "List what the idea needs",
      ops: [{ op: "setFitRequirements", requirements: fitRequirements }],
    };
    const res = await app.request(`/v1/reports/${id}/patches`, {
      method: "POST",
      headers: { ...H, "content-type": "application/json" },
      body: JSON.stringify(patch),
    });
    expect(res.status, await res.clone().text()).toBe(201);

    const version = before.version + 1;
    const { report } = await json<{ report: Report }>(`/reports/${id}/versions/latest`);
    // The engine writes its defaults (`manual`, `founderInput`) on any patched report: nothing stored is lost.
    expect(report).toMatchObject({ ...before.report, version, createdAt: report.createdAt, fitRequirements });
    expect((await repo.getVersion(id, version))?.report).toEqual(report);
    expect((await repo.getVersion(id, before.version))?.report).toEqual(before.report);
    await get(`/reports/${id}/diff?from=${before.version}&to=${version}`);
    await get(`/ideas/${id}/report.pdf?version=${version}`);
    await get(`/ideas/${id}/launch/export?format=markdown`);
    await get(`/ideas/${id}/launch/export?format=zip`);
  });
});
