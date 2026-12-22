import type Database from "better-sqlite3";
import type { ChatMessage } from "@mye/contracts";
import type { ChatStore, SessionRec, TurnRec } from "@mye/chat";

interface MsgRow {
  id: string;
  session_id: string;
  role: ChatMessage["role"];
  persona_id: string | null;
  mode: ChatMessage["mode"];
  content: string;
  actions_json: string | null;
  created_at: string;
}

const toMessage = (r: MsgRow): ChatMessage => ({
  id: r.id,
  sessionId: r.session_id,
  role: r.role,
  ...(r.persona_id ? { personaId: r.persona_id as NonNullable<ChatMessage["personaId"]> } : {}),
  mode: r.mode,
  content: r.content,
  createdAt: r.created_at,
  ...(r.actions_json ? { actions: JSON.parse(r.actions_json) as NonNullable<ChatMessage["actions"]> } : {}),
});

/** SQLite implementation of services/chat's ChatStore, on the api's database (tables: migration 2). */
export class SqliteChatStore implements ChatStore {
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

  getSession(userId: string, id: string): SessionRec | null {
    const r = this.q("SELECT id, user_id, idea_id, created_at FROM chat_sessions WHERE id = ? AND user_id = ?").get(id, userId) as
      | { id: string; user_id: string; idea_id: string | null; created_at: string }
      | undefined;
    return r ? { id: r.id, userId: r.user_id, ...(r.idea_id ? { ideaId: r.idea_id } : {}), createdAt: r.created_at } : null;
  }

  listSessions(userId: string, ideaId: string | undefined, limit: number): SessionRec[] {
    const rows = (
      ideaId === undefined
        ? this.q("SELECT * FROM chat_sessions WHERE user_id = ? AND idea_id IS NULL ORDER BY rowid DESC LIMIT ?").all(userId, limit)
        : this.q("SELECT * FROM chat_sessions WHERE user_id = ? AND idea_id = ? ORDER BY rowid DESC LIMIT ?").all(userId, ideaId, limit)
    ) as { id: string; user_id: string; idea_id: string | null; created_at: string }[];
    return rows.map((r) => ({ id: r.id, userId: r.user_id, ...(r.idea_id ? { ideaId: r.idea_id } : {}), createdAt: r.created_at }));
  }

  messages(sessionId: string, limit: number): ChatMessage[] {
    const rows = this.q("SELECT * FROM (SELECT rowid AS rid, * FROM chat_messages WHERE session_id = ? ORDER BY rowid DESC LIMIT ?) ORDER BY rid").all(sessionId, limit) as MsgRow[];
    return rows.map(toMessage);
  }

  private insertMessage(turnId: string, m: ChatMessage) {
    this.q(
      "INSERT INTO chat_messages (id, session_id, turn_id, role, persona_id, mode, content, actions_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(m.id, m.sessionId, turnId, m.role, m.personaId ?? null, m.mode, m.content, m.actions ? JSON.stringify(m.actions) : null, m.createdAt);
  }

  begin({ session, turn, message }: { session?: SessionRec; turn: TurnRec; message: ChatMessage }): void {
    this.db.transaction(() => {
      if (session) this.q("INSERT INTO chat_sessions (id, user_id, idea_id, created_at) VALUES (?, ?, ?, ?)").run(session.id, session.userId, session.ideaId ?? null, session.createdAt);
      this.q("INSERT INTO chat_turns (id, session_id, user_id, mode, state, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(turn.id, turn.sessionId, turn.userId, turn.mode, turn.state, turn.createdAt);
      this.insertMessage(turn.id, message);
    })();
  }

  rollback(turnId: string, dropSession: boolean): void {
    this.db.transaction(() => {
      const t = this.getTurn(turnId);
      this.q("DELETE FROM chat_messages WHERE turn_id = ?").run(turnId);
      this.q("DELETE FROM chat_turns WHERE id = ?").run(turnId);
      if (t && dropSession) this.q("DELETE FROM chat_sessions WHERE id = ?").run(t.sessionId);
    })();
  }

  getTurn(id: string): TurnRec | null {
    const r = this.q("SELECT * FROM chat_turns WHERE id = ?").get(id) as
      | { id: string; session_id: string; user_id: string; mode: TurnRec["mode"]; state: TurnRec["state"]; created_at: string }
      | undefined;
    return r ? { id: r.id, sessionId: r.session_id, userId: r.user_id, mode: r.mode, state: r.state, createdAt: r.created_at } : null;
  }

  runningTurn(sessionId: string, since: string): TurnRec | null {
    const r = this.q("SELECT id FROM chat_turns WHERE session_id = ? AND state = 'running' AND created_at >= ? LIMIT 1").get(sessionId, since) as { id: string } | undefined;
    return r ? this.getTurn(r.id) : null;
  }

  finish(turnId: string, state: "done" | "error", messages: ChatMessage[]): boolean {
    return this.db.transaction(() => {
      const moved = this.q("UPDATE chat_turns SET state = ? WHERE id = ? AND state = 'running'").run(state, turnId);
      if (moved.changes !== 1) return false;
      for (const m of messages) this.insertMessage(turnId, m);
      return true;
    })();
  }
}
