import Database from "better-sqlite3";
import { gunzipSync, gzipSync } from "node:zlib";
import type { IdeaBrief, PartialScenario, Report } from "@mye/contracts";
import { migrate } from "./db/migrations.js";
import { SqliteQaRepo } from "./qa-repo.js";
import { ConflictError, type IdeaFields, type Repo } from "./repo.js";
import type { Idea, IntakeRecord, IntakeSnapshot, Stage, StoredVersion, VersionSummary } from "./types.js";

export interface RunRecord {
  id: string;
  ideaId: string;
  userId: string;
  state: string;
  /** Opaque status document (usage, error, ...). */
  status: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface StoredEvent {
  seq: number;
  ts: string;
  type: string;
  [k: string]: unknown;
}

interface IdeaRow { user_id: string; id: string; raw: string; stage: Stage; current_version: number; created_at: string; title?: string | null; summary?: string | null;
  intake_status?: string | null; brief_json?: string | null; scenario_json?: string | null; intake_json?: string | null }

/** A corrupt JSON column is treated as absent; only the column name is logged. */
function parseCol<T>(text: string | null | undefined, column: string): T | undefined {
  if (!text) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch {
    console.warn(JSON.stringify({ level: "warn", msg: "unparsable idea column ignored", column }));
    return undefined;
  }
}

const toIdea = (r: IdeaRow): Idea => {
  const brief = parseCol<IdeaBrief>(r.brief_json, "brief_json");
  const scenario = parseCol<PartialScenario>(r.scenario_json, "scenario_json");
  return { id: r.id, userId: r.user_id, raw: r.raw, stage: r.stage, currentVersion: r.current_version, createdAt: r.created_at,
  ...(r.title ? { title: r.title } : {}),
  ...(r.summary ? { summary: r.summary } : {}),
  ...(r.intake_status ? { intakeStatus: r.intake_status as NonNullable<Idea["intakeStatus"]> } : {}),
  ...(brief ? { brief } : {}),
  ...(scenario ? { scenario } : {}),
  };
};
const json = (v: unknown): string | null => (v === undefined || v === null ? null : JSON.stringify(v));

export class SqliteRepo implements Repo {
  readonly db: Database.Database;
  /** Founder Q&A rows (same database). */
  readonly qa: SqliteQaRepo;
  private readonly cache = new Map<string, Database.Statement>();

  constructor(path: string) {
    // Single-user local runtime: versions/patches are keyed by idea id alone (ideas are user-scoped, ids are not).
    // Multi-user would add user_id to those keys via a new migration.
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("foreign_keys = ON");
    this.db.pragma("busy_timeout = 5000");
    migrate(this.db);
    this.qa = new SqliteQaRepo(this.db);
  }

  close() {
    this.db.close();
  }

  private q(sql: string): Database.Statement {
    let s = this.cache.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.cache.set(sql, s);
    }
    return s;
  }

  async createIdea(idea: Idea, intake?: IntakeRecord) {
    try {
      this.q(
        "INSERT INTO ideas (user_id, id, raw, stage, current_version, created_at, title, summary, intake_status, brief_json, scenario_json, intake_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        idea.userId, idea.id, idea.raw, idea.stage, idea.currentVersion, idea.createdAt, idea.title ?? null, idea.summary ?? null,
        idea.intakeStatus ?? null, json(idea.brief), json(idea.scenario), json(intake),
      );
    } catch (e) {
      if (isConstraint(e)) throw new ConflictError(`idea ${idea.id} already exists`);
      throw e;
    }
  }

  async updateIdea(userId: string, ideaId: string, fields: IdeaFields) {
    const tx = this.db.transaction(() => {
      this.q("UPDATE ideas SET title = COALESCE(?, title), summary = COALESCE(?, summary) WHERE user_id = ? AND id = ?").run(fields.title ?? null, fields.summary ?? null, userId, ideaId);
      if (fields.scenario !== undefined) {
        const r = this.q("SELECT scenario_json FROM ideas WHERE user_id = ? AND id = ?").get(userId, ideaId) as { scenario_json: string | null } | undefined;
        if (r) {
          const merged = { ...parseCol<PartialScenario>(r.scenario_json, "scenario_json"), ...fields.scenario };
          this.q("UPDATE ideas SET scenario_json = ? WHERE user_id = ? AND id = ?").run(JSON.stringify(merged), userId, ideaId);
        }
      }
    });
    tx();
    return this.getIdea(userId, ideaId);
  }

  async getIntake(userId: string, ideaId: string) {
    const r = this.q("SELECT intake_json FROM ideas WHERE user_id = ? AND id = ?").get(userId, ideaId) as { intake_json: string | null } | undefined;
    return parseCol<IntakeRecord>(r?.intake_json, "intake_json") ?? null;
  }

  async saveIntake(userId: string, ideaId: string, s: IntakeSnapshot) {
    const r = this.q("UPDATE ideas SET intake_status = ?, brief_json = ?, scenario_json = ?, intake_json = ? WHERE user_id = ? AND id = ?").run(
      s.status, json(s.brief), json(s.scenario), json(s.record), userId, ideaId,
    );
    return r.changes > 0;
  }

  async getIdea(userId: string, ideaId: string) {
    const r = this.q("SELECT * FROM ideas WHERE user_id = ? AND id = ?").get(userId, ideaId) as IdeaRow | undefined;
    return r ? toIdea(r) : null;
  }

  async listIdeas(userId: string) {
    return (this.q("SELECT * FROM ideas WHERE user_id = ? ORDER BY rowid").all(userId) as IdeaRow[]).map(toIdea);
  }

  async setStage(userId: string, ideaId: string, stage: Stage, expected?: Stage) {
    const r =
      expected === undefined
        ? this.q("UPDATE ideas SET stage = ? WHERE user_id = ? AND id = ?").run(stage, userId, ideaId)
        : this.q("UPDATE ideas SET stage = ? WHERE user_id = ? AND id = ? AND stage = ?").run(stage, userId, ideaId, expected);
    return r.changes > 0;
  }

  async appendVersion(userId: string, ideaId: string, v: StoredVersion) {
    const n = v.summary.version;
    const gz = gzipSync(JSON.stringify(v.report));
    const tx = this.db.transaction(() => {
      const moved = this.q("UPDATE ideas SET current_version = ? WHERE user_id = ? AND id = ? AND current_version = ?").run(n, userId, ideaId, n - 1);
      if (moved.changes !== 1) throw new ConflictError(`version ${n} conflicts`);
      this.q("INSERT INTO versions (idea_id, version, report_gz, summary_json, created_at) VALUES (?, ?, ?, ?, ?)").run(
        ideaId, n, gz, JSON.stringify(v.summary), v.summary.createdAt,
      );
      if (v.patch) {
        this.q("INSERT INTO patches (idea_id, version, author, patch_json) VALUES (?, ?, ?, ?)").run(ideaId, n, v.patch.author.id, JSON.stringify(v.patch));
      }
    });
    try {
      tx();
    } catch (e) {
      if (isConstraint(e)) throw new ConflictError(`version ${n} conflicts`);
      throw e;
    }
  }

  async getVersion(ideaId: string, version: number) {
    const r = this.q("SELECT report_gz, summary_json FROM versions WHERE idea_id = ? AND version = ?").get(ideaId, version) as
      | { report_gz: Buffer; summary_json: string }
      | undefined;
    if (!r) return null;
    const out: StoredVersion = { report: JSON.parse(gunzipSync(r.report_gz).toString("utf8")) as Report, summary: JSON.parse(r.summary_json) as VersionSummary };
    const p = this.q("SELECT patch_json FROM patches WHERE idea_id = ? AND version = ?").get(ideaId, version) as { patch_json: string } | undefined;
    if (p) out.patch = JSON.parse(p.patch_json);
    return out;
  }

  async listVersions(ideaId: string) {
    return (this.q("SELECT summary_json FROM versions WHERE idea_id = ? ORDER BY version").all(ideaId) as { summary_json: string }[]).map(
      (r) => JSON.parse(r.summary_json) as VersionSummary,
    );
  }

  /* ---------- runs + events (relay) ---------- */

  putRun(run: RunRecord): void {
    this.q(
      `INSERT INTO runs (id, idea_id, user_id, state, status_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET idea_id = CASE WHEN runs.idea_id = 'unknown' THEN excluded.idea_id ELSE runs.idea_id END, state = excluded.state, status_json = excluded.status_json, updated_at = excluded.updated_at`,
    ).run(run.id, run.ideaId, run.userId, run.state, JSON.stringify(run.status), run.createdAt, run.updatedAt);
  }

  getRun(runId: string): RunRecord | null {
    const r = this.q("SELECT * FROM runs WHERE id = ?").get(runId) as
      | { id: string; idea_id: string; user_id: string; state: string; status_json: string; created_at: string; updated_at: string }
      | undefined;
    return r ? { id: r.id, ideaId: r.idea_id, userId: r.user_id, state: r.state, status: JSON.parse(r.status_json), createdAt: r.created_at, updatedAt: r.updated_at } : null;
  }

  /** Removes a run row and its events (a chat turn that never started). */
  deleteRun(runId: string): void {
    this.db.transaction(() => {
      this.q("DELETE FROM events WHERE run_id = ?").run(runId);
      this.q("DELETE FROM runs WHERE id = ?").run(runId);
    })();
  }

  /**
   * Newest first. Chat turns (status.kind = "chat") are not runs of the idea and are left out. `limit` counts re-score runs and
   * the other runs apart, so many re-scores cannot push the due-diligence run off the list.
   */
  listRunsForIdea(userId: string, ideaId: string, limit = 50): RunRecord[] {
    const rows = this.q(
      `SELECT * FROM (
         SELECT *, rowid AS rid, ROW_NUMBER() OVER (PARTITION BY id LIKE 'rescore-%' ORDER BY created_at DESC, rowid DESC) AS n
         FROM runs WHERE user_id = ? AND idea_id = ? AND COALESCE(json_extract(status_json, '$.kind'), '') <> 'chat'
       ) WHERE n <= ? ORDER BY created_at DESC, rid DESC`,
    ).all(userId, ideaId, limit) as {
      id: string; idea_id: string; user_id: string; state: string; status_json: string; created_at: string; updated_at: string;
    }[];
    return rows.map((r) => ({ id: r.id, ideaId: r.idea_id, userId: r.user_id, state: r.state, status: JSON.parse(r.status_json), createdAt: r.created_at, updatedAt: r.updated_at }));
  }

  /** Idempotent on (runId, seq). Returns the number of newly stored events. */
  appendEvents(runId: string, events: readonly StoredEvent[]): number {
    const ins = this.q("INSERT OR IGNORE INTO events (run_id, seq, ts, type, json) VALUES (?, ?, ?, ?, ?)");
    return this.db.transaction(() => {
      let n = 0;
      for (const e of events) n += ins.run(runId, e.seq, e.ts, e.type, JSON.stringify(e)).changes;
      return n;
    })();
  }

  hasEvent(runId: string, seq: number): boolean {
    return this.q("SELECT 1 FROM events WHERE run_id = ? AND seq = ?").get(runId, seq) !== undefined;
  }

  countEvents(runId: string): number {
    return (this.q("SELECT COUNT(*) AS n FROM events WHERE run_id = ?").get(runId) as { n: number }).n;
  }

  eventsSince(runId: string, afterSeq: number, limit = 500): StoredEvent[] {
    return (this.q("SELECT json FROM events WHERE run_id = ? AND seq > ? ORDER BY seq LIMIT ?").all(runId, afterSeq, limit) as { json: string }[]).map(
      (r) => JSON.parse(r.json) as StoredEvent,
    );
  }

  /** Closes rescore runs that were still open when the previous process died (the sweep at start). */
  failOpenRescoreRuns(code: string, message: string, at: string): number {
    return this.q(
      `UPDATE runs SET state = 'error', updated_at = ?, status_json = json_set(status_json, '$.endedAt', ?, '$.error', json_object('code', ?, 'message', ?))
       WHERE state IN ('queued', 'running') AND json_extract(status_json, '$.kind') = 'rescore'`,
    ).run(at, at, code, message).changes;
  }

  /** Deletes events with ts older than `days` days; returns rows removed. */
  purgeEventsOlderThan(days: number, now: Date = new Date()): number {
    const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();
    return this.q("DELETE FROM events WHERE ts < ?").run(cutoff).changes;
  }
}

function isConstraint(e: unknown): boolean {
  return typeof (e as { code?: unknown }).code === "string" && (e as { code: string }).code.startsWith("SQLITE_CONSTRAINT");
}
