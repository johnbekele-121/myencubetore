import type Database from "better-sqlite3";

/** Ordered, append-only. Never edit an applied entry; add a new one. */
export const MIGRATIONS: readonly string[] = [
  `CREATE TABLE ideas (
     user_id TEXT NOT NULL,
     id TEXT NOT NULL,
     raw TEXT NOT NULL,
     stage TEXT NOT NULL,
     current_version INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL,
     PRIMARY KEY (user_id, id)
   );
   CREATE INDEX ideas_by_user ON ideas (user_id, created_at);
   CREATE TABLE versions (
     idea_id TEXT NOT NULL,
     version INTEGER NOT NULL,
     report_gz BLOB NOT NULL,
     summary_json TEXT NOT NULL,
     created_at TEXT NOT NULL,
     PRIMARY KEY (idea_id, version)
   );
   CREATE TABLE patches (
     idea_id TEXT NOT NULL,
     version INTEGER NOT NULL,
     author TEXT NOT NULL,
     patch_json TEXT NOT NULL,
     PRIMARY KEY (idea_id, version)
   );
   CREATE TABLE runs (
     id TEXT PRIMARY KEY,
     idea_id TEXT NOT NULL,
     user_id TEXT NOT NULL,
     state TEXT NOT NULL,
     status_json TEXT NOT NULL,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   );
   CREATE TABLE events (
     run_id TEXT NOT NULL,
     seq INTEGER NOT NULL,
     ts TEXT NOT NULL,
     type TEXT NOT NULL,
     json TEXT NOT NULL,
     PRIMARY KEY (run_id, seq)
   );
   CREATE INDEX events_by_run_seq ON events (run_id, seq);
   CREATE INDEX events_by_ts ON events (ts);`,
  // 2: founder Q&A (questions proposed by personas via ask_founder, the founder's answer and the verdict)
  `CREATE TABLE questions (
     id TEXT PRIMARY KEY,
     idea_id TEXT NOT NULL,
     by_persona TEXT NOT NULL,
     dimension TEXT NOT NULL,
     question TEXT NOT NULL,
     question_key TEXT NOT NULL,
     why TEXT NOT NULL,
     rubric_json TEXT NOT NULL,
     status TEXT NOT NULL,
     created_at TEXT NOT NULL,
     answer_json TEXT,
     UNIQUE (idea_id, by_persona, question_key)
   );
   CREATE INDEX questions_by_idea ON questions (idea_id);`,
  // 3: answer attempts per question (capped by the api)
  `ALTER TABLE questions ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;`,
  // 4: chat sessions, turns and messages (services/chat). A turn id doubles as its run id in \`runs\` / \`events\`.
  `CREATE TABLE IF NOT EXISTS chat_sessions (
     id TEXT PRIMARY KEY,
     user_id TEXT NOT NULL,
     idea_id TEXT,
     created_at TEXT NOT NULL
   );
   CREATE INDEX IF NOT EXISTS chat_sessions_by_user_idea ON chat_sessions (user_id, idea_id);
   CREATE TABLE IF NOT EXISTS chat_turns (
     id TEXT PRIMARY KEY,
     session_id TEXT NOT NULL,
     user_id TEXT NOT NULL,
     mode TEXT NOT NULL,
     state TEXT NOT NULL,
     created_at TEXT NOT NULL
   );
   CREATE INDEX IF NOT EXISTS chat_turns_by_session ON chat_turns (session_id, state);
   CREATE TABLE IF NOT EXISTS chat_messages (
     id TEXT PRIMARY KEY,
     session_id TEXT NOT NULL,
     turn_id TEXT NOT NULL,
     role TEXT NOT NULL,
     persona_id TEXT,
     mode TEXT NOT NULL,
     content TEXT NOT NULL,
     actions_json TEXT,
     created_at TEXT NOT NULL
   );
   CREATE INDEX IF NOT EXISTS chat_messages_by_session ON chat_messages (session_id);
   CREATE INDEX IF NOT EXISTS chat_messages_by_turn ON chat_messages (turn_id);`,
  // 5: stage artefacts (prototype spec, build plan), append-only versions per idea and kind
  `CREATE TABLE IF NOT EXISTS stage_artifacts (
     idea_id TEXT NOT NULL,
     kind TEXT NOT NULL,
     version INTEGER NOT NULL,
     json TEXT NOT NULL,
     created_at TEXT NOT NULL,
     prototype_version INTEGER,
     report_version INTEGER,
     PRIMARY KEY (idea_id, kind, version)
   );`,
  // 6: idea digest, a clean title and one-sentence summary (nullable; old ideas have none)
  `ALTER TABLE ideas ADD COLUMN title TEXT;
   ALTER TABLE ideas ADD COLUMN summary TEXT;`,
  // 7: guided intake: status, brief, scenario and the transcript ({exchanges, note?, dirty?}) of an idea (all nullable; old ideas have none)
  `ALTER TABLE ideas ADD COLUMN intake_status TEXT;
   ALTER TABLE ideas ADD COLUMN brief_json TEXT;
   ALTER TABLE ideas ADD COLUMN scenario_json TEXT;
   ALTER TABLE ideas ADD COLUMN intake_json TEXT;`,
  // 8: scoring model 2: the dimension key a question is about (nullable; old questions fall back to the owning persona's single dimension on read)
  `ALTER TABLE questions ADD COLUMN dimension_key TEXT;`,
  // 9: re-score after an answer: the Rescore state of a question (nullable JSON; old questions have none). Its column may already exist (COLUMN_MAY_EXIST).
  `ALTER TABLE questions ADD COLUMN rescore_json TEXT;`,
];

/**
 * Migrations whose column may already be there without their schema_migrations row (a database touched by a renumbered or merged
 * migration): SQLite has no ADD COLUMN IF NOT EXISTS. Only a migration that is one single ADD COLUMN may be listed, because the
 * error is then the same as "already applied"; every other migration fails and rolls back.
 */
const COLUMN_MAY_EXIST: ReadonlySet<number> = new Set([9]);

export function migrate(db: Database.Database, migrations: readonly string[] = MIGRATIONS): void {
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  const applied = new Set((db.prepare("SELECT id FROM schema_migrations").all() as { id: number }[]).map((r) => r.id));
  const mark = db.prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)");
  migrations.forEach((sql, i) => {
    if (applied.has(i + 1)) return;
    db.transaction(() => {
      try {
        db.exec(sql);
      } catch (e) {
        if (!COLUMN_MAY_EXIST.has(i + 1) || !/duplicate column name/i.test((e as Error).message)) throw e;
      }
      mark.run(i + 1, new Date().toISOString());
    })();
  });
}

