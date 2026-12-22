import type { ChatMessage, ChatMode } from "@mye/contracts";

export interface SessionRec {
  id: string;
  userId: string;
  ideaId?: string;
  createdAt: string;
}

export type TurnState = "running" | "done" | "error";

export interface TurnRec {
  id: string;
  sessionId: string;
  userId: string;
  mode: ChatMode;
  state: TurnState;
  createdAt: string;
}

/**
 * Persistence port for chat. services/api implements it over the shared SQLite file (see
 * services/api/src/chat-store.ts); the in-memory version below backs tests. All methods are synchronous:
 * better-sqlite3 is, and the busy check + insert must not interleave with another request.
 */
export interface ChatStore {
  getSession(userId: string, id: string): SessionRec | null;
  /** Newest first. `ideaId` undefined = sessions not bound to an idea. */
  listSessions(userId: string, ideaId: string | undefined, limit: number): SessionRec[];
  /** Oldest first; the most recent `limit` messages. */
  messages(sessionId: string, limit: number): ChatMessage[];
  /** One atomic step: optional new session, the turn (state running) and the user's message. */
  begin(input: { session?: SessionRec; turn: TurnRec; message: ChatMessage }): void;
  /** Undo `begin` when the turn could not be started (also drops the session if `dropSession`). */
  rollback(turnId: string, dropSession: boolean): void;
  getTurn(id: string): TurnRec | null;
  /** A running turn of the session created at or after `since` (older ones are considered dead). */
  runningTurn(sessionId: string, since: string): TurnRec | null;
  /** Ends a running turn and stores its messages atomically. Returns false if the turn was not running. */
  finish(turnId: string, state: "done" | "error", messages: ChatMessage[]): boolean;
}

export class InMemoryChatStore implements ChatStore {
  private sessions = new Map<string, SessionRec>();
  private turns = new Map<string, TurnRec>();
  private msgs = new Map<string, ChatMessage[]>();

  getSession(userId: string, id: string) {
    const s = this.sessions.get(id);
    return s && s.userId === userId ? { ...s } : null;
  }
  listSessions(userId: string, ideaId: string | undefined, limit: number) {
    return [...this.sessions.values()]
      .filter((s) => s.userId === userId && s.ideaId === ideaId)
      .reverse()
      .slice(0, limit)
      .map((s) => ({ ...s }));
  }
  messages(sessionId: string, limit: number): ChatMessage[] {
    return (this.msgs.get(sessionId) ?? []).slice(-limit).map((m) => ({ ...m }));
  }
  begin({ session, turn, message }: { session?: SessionRec; turn: TurnRec; message: ChatMessage }) {
    if (session) this.sessions.set(session.id, { ...session });
    this.turns.set(turn.id, { ...turn });
    this.msgs.set(turn.sessionId, [...(this.msgs.get(turn.sessionId) ?? []), message]);
  }
  rollback(turnId: string, dropSession: boolean) {
    const t = this.turns.get(turnId);
    if (!t) return;
    this.turns.delete(turnId);
    if (dropSession) {
      this.sessions.delete(t.sessionId);
      this.msgs.delete(t.sessionId);
    } else {
      const list = this.msgs.get(t.sessionId) ?? [];
      this.msgs.set(t.sessionId, list.slice(0, -1));
    }
  }
  getTurn(id: string) {
    const t = this.turns.get(id);
    return t ? { ...t } : null;
  }
  runningTurn(sessionId: string, since: string) {
    for (const t of this.turns.values()) if (t.sessionId === sessionId && t.state === "running" && t.createdAt >= since) return { ...t };
    return null;
  }
  finish(turnId: string, state: "done" | "error", messages: ChatMessage[]) {
    const t = this.turns.get(turnId);
    if (!t || t.state !== "running") return false;
    t.state = state;
    this.msgs.set(t.sessionId, [...(this.msgs.get(t.sessionId) ?? []), ...messages]);
    return true;
  }
}
