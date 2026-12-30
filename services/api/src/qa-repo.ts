import type Database from "better-sqlite3";
import type { AnswerRecord, ProposedQuestion, Question, Rescore } from "@mye/contracts";

/** Max questions kept per idea (QuestionList.questions maxItems). */
export const MAX_QUESTIONS_PER_IDEA = 500;

/**
 * Q&A persistence. Synchronous on purpose: the event relay stores questions inside its own SQLite
 * transaction when run.done arrives.
 */
export interface QaRepo {
  /** Stores new open questions; (by, question) already present for the idea is skipped. Returns those stored. */
  addQuestions(ideaId: string, proposed: readonly ProposedQuestion[], createdAt: string, newId: () => string): Question[];
  listQuestions(ideaId: string): Question[];
  getQuestion(ideaId: string, questionId: string): Question | null;
  /** Stores the answer and status. Returns the updated question, or null when it is unknown or already accepted. */
  recordAnswer(ideaId: string, questionId: string, answer: AnswerRecord, status: Question["status"]): Question | null;
  /** Answers recorded so far for the question (0 when unknown). */
  attempts(ideaId: string, questionId: string): number;
  /** Stores the re-score state of a question. False when the question is unknown. */
  setRescore(ideaId: string, questionId: string, rescore: Rescore): boolean;
  /** Removes the stored re-score of a question (a new answer replaces the verdict it was based on). */
  clearRescore(ideaId: string, questionId: string): void;
  /** Questions whose re-score is `running` become `failed` with failReason `interrupted` (no run survives a restart). Returns how many. */
  failRunningRescores(): number;
}

/** Max answers per question (the api refuses further attempts with 409). */
export const MAX_ANSWER_ATTEMPTS = 3;

const dedupeKey = (by: string, question: string) => `${by}\u0000${question.trim().replace(/\s+/g, " ").toLowerCase()}`;

export class InMemoryQaRepo implements QaRepo {
  private rows = new Map<string, Question[]>();
  private tries = new Map<string, number>();

  addQuestions(ideaId: string, proposed: readonly ProposedQuestion[], createdAt: string, newId: () => string): Question[] {
    const list = this.rows.get(ideaId) ?? [];
    const seen = new Set(list.map((q) => dedupeKey(q.by, q.question)));
    const added: Question[] = [];
    for (const p of proposed) {
      if (list.length >= MAX_QUESTIONS_PER_IDEA) break;
      const k = dedupeKey(p.by, p.question);
      if (seen.has(k)) continue;
      seen.add(k);
      const q: Question = { id: newId(), ideaId, by: p.by, dimension: p.dimension, ...(p.dimensionKey ? { dimensionKey: p.dimensionKey } : {}), question: p.question, why: p.why, rubric: [...p.rubric], status: "open", createdAt };
      list.push(q);
      added.push(structuredClone(q));
    }
    this.rows.set(ideaId, list);
    return added;
  }
  listQuestions(ideaId: string) {
    return structuredClone(this.rows.get(ideaId) ?? []);
  }
  getQuestion(ideaId: string, questionId: string) {
    const q = this.rows.get(ideaId)?.find((x) => x.id === questionId);
    return q ? structuredClone(q) : null;
  }
  recordAnswer(ideaId: string, questionId: string, answer: AnswerRecord, status: Question["status"]) {
    const q = this.rows.get(ideaId)?.find((x) => x.id === questionId);
    if (!q || q.status === "accepted") return null;
    q.answer = structuredClone(answer);
    q.status = status;
    this.tries.set(`${ideaId}/${questionId}`, this.attempts(ideaId, questionId) + 1);
    return structuredClone(q);
  }
  attempts(ideaId: string, questionId: string) {
    return this.tries.get(`${ideaId}/${questionId}`) ?? 0;
  }
  setRescore(ideaId: string, questionId: string, rescore: Rescore) {
    const q = this.rows.get(ideaId)?.find((x) => x.id === questionId);
    if (!q) return false;
    q.rescore = structuredClone(rescore);
    return true;
  }
  clearRescore(ideaId: string, questionId: string) {
    const q = this.rows.get(ideaId)?.find((x) => x.id === questionId);
    if (q) delete q.rescore;
  }
  failRunningRescores() {
    let n = 0;
    for (const list of this.rows.values()) {
      for (const q of list) {
        if (q.rescore?.status === "running") {
          q.rescore = { ...q.rescore, status: "failed", failReason: "interrupted" };
          n++;
        }
      }
    }
    return n;
  }
}

interface QuestionRow {
  id: string;
  idea_id: string;
  by_persona: string;
  dimension: string;
  dimension_key: string | null;
  question: string;
  why: string;
  rubric_json: string;
  status: Question["status"];
  created_at: string;
  answer_json: string | null;
  rescore_json: string | null;
}

const withRescore = (rescore: Rescore | undefined) => (rescore ? { rescore } : {});

type SkipReason = NonNullable<Rescore["skipReason"]>;
type FailReason = NonNullable<Rescore["failReason"]>;
// What `note` held before skipReason and failReason existed. `rejected` was stored as "rejected: <detail>".
const OLD_SKIPS: readonly string[] = ["legacy-report", "unassessed", "manual-score"] satisfies SkipReason[];
const OLD_FAILS: readonly string[] = ["busy", "provider", "timeout", "interrupted", "cancelled", "budget", "validation", "internal"] satisfies FailReason[];

/** A row stored before the typed reasons, read with them (the database is not rewritten). An unknown note stays as it is. */
function upgradeRescore(r: Rescore): Rescore {
  const { note, ...rest } = r;
  if (typeof note !== "string" || r.skipReason || r.failReason) return r;
  if (r.status === "skipped" && OLD_SKIPS.includes(note)) return { ...rest, skipReason: note as SkipReason };
  if (r.status !== "failed") return r;
  if (OLD_FAILS.includes(note)) return { ...rest, failReason: note as FailReason };
  const detail = /^rejected: (.*)$/s.exec(note)?.[1];
  return detail === undefined ? r : { ...rest, failReason: "rejected", note: detail };
}

/** A damaged `rescore_json` reads as "no re-score state": it must not break the questions route. */
function parseRescore(raw: string | null): Rescore | undefined {
  if (!raw) return undefined;
  try {
    const v = JSON.parse(raw) as Partial<Rescore> | null;
    return typeof v?.status === "string" && typeof v.dimensionKey === "string" ? upgradeRescore(v as Rescore) : undefined;
  } catch {
    return undefined;
  }
}

const toQuestion = (r: QuestionRow): Question => ({
  id: r.id,
  ideaId: r.idea_id,
  by: r.by_persona as Question["by"],
  dimension: r.dimension,
  ...(r.dimension_key ? { dimensionKey: r.dimension_key } : {}),
  question: r.question,
  why: r.why,
  rubric: JSON.parse(r.rubric_json) as Question["rubric"],
  status: r.status,
  createdAt: r.created_at,
  ...(r.answer_json ? { answer: JSON.parse(r.answer_json) as AnswerRecord } : {}),
  ...withRescore(parseRescore(r.rescore_json)),
});

/** Q&A rows in the same database as the rest of the api (table `questions`, migration 2). */
export class SqliteQaRepo implements QaRepo {
  private readonly cache = new Map<string, Database.Statement>();
  constructor(private readonly db: Database.Database) {}

  private q(sql: string): Database.Statement {
    let s = this.cache.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.cache.set(sql, s);
    }
    return s;
  }

  addQuestions(ideaId: string, proposed: readonly ProposedQuestion[], createdAt: string, newId: () => string): Question[] {
    const count = this.q("SELECT COUNT(*) AS n FROM questions WHERE idea_id = ?");
    const ins = this.q(
      `INSERT OR IGNORE INTO questions (id, idea_id, by_persona, dimension, question, question_key, why, rubric_json, status, created_at, dimension_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
    );
    return this.db.transaction(() => {
      let n = (count.get(ideaId) as { n: number }).n;
      const added: Question[] = [];
      for (const p of proposed) {
        if (n >= MAX_QUESTIONS_PER_IDEA) break;
        const id = newId();
        const r = ins.run(id, ideaId, p.by, p.dimension, p.question, dedupeKey(p.by, p.question), p.why, JSON.stringify(p.rubric), createdAt, p.dimensionKey ?? null);
        if (r.changes === 1) {
          n++;
          added.push({ id, ideaId, by: p.by, dimension: p.dimension, ...(p.dimensionKey ? { dimensionKey: p.dimensionKey } : {}), question: p.question, why: p.why, rubric: [...p.rubric], status: "open", createdAt });
        }
      }
      return added;
    })();
  }

  listQuestions(ideaId: string) {
    return (this.q("SELECT * FROM questions WHERE idea_id = ? ORDER BY rowid").all(ideaId) as QuestionRow[]).map(toQuestion);
  }

  getQuestion(ideaId: string, questionId: string) {
    const r = this.q("SELECT * FROM questions WHERE idea_id = ? AND id = ?").get(ideaId, questionId) as QuestionRow | undefined;
    return r ? toQuestion(r) : null;
  }

  recordAnswer(ideaId: string, questionId: string, answer: AnswerRecord, status: Question["status"]) {
    const r = this.q("UPDATE questions SET answer_json = ?, status = ?, attempts = attempts + 1 WHERE idea_id = ? AND id = ? AND status != 'accepted'").run(
      JSON.stringify(answer), status, ideaId, questionId,
    );
    return r.changes === 1 ? this.getQuestion(ideaId, questionId) : null;
  }

  attempts(ideaId: string, questionId: string) {
    const r = this.q("SELECT attempts FROM questions WHERE idea_id = ? AND id = ?").get(ideaId, questionId) as { attempts: number } | undefined;
    return r?.attempts ?? 0;
  }

  setRescore(ideaId: string, questionId: string, rescore: Rescore) {
    return this.q("UPDATE questions SET rescore_json = ? WHERE idea_id = ? AND id = ?").run(JSON.stringify(rescore), ideaId, questionId).changes === 1;
  }

  clearRescore(ideaId: string, questionId: string) {
    this.q("UPDATE questions SET rescore_json = NULL WHERE idea_id = ? AND id = ?").run(ideaId, questionId);
  }

  failRunningRescores() {
    return this.q(
      `UPDATE questions SET rescore_json = json_set(rescore_json, '$.status', 'failed', '$.failReason', 'interrupted')
       WHERE CASE WHEN json_valid(rescore_json) THEN json_extract(rescore_json, '$.status') END = 'running'`,
    ).run().changes;
  }
}
