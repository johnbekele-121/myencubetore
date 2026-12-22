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
  /** Oldest first; the most recent `limit` messages, optionally only those before message `beforeId`. */
  messages(sessionId: string, limit: number, beforeId?: string): ChatMessage[];
  /** One atomic step: optional new session, the turn (state running) and the user's message. */
  begin(input: { session?: SessionRec; turn: TurnRec; message: ChatMessage }): void;
  /** Undo `begin` when the turn could not be started (also drops the session if `dropSession`). */
  rollback(turnId: string, dropSession: boolean): void;
  getTurn(id: string): TurnRec | null;
  /** The running turn of a session, if any. */
  runningTurn(sessionId: string): TurnRec | null;
  /** Every running turn (of one session when given), oldest first. */
  runningTurns(sessionId?: string): TurnRec[];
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
  messages(sessionId: string, limit: number, beforeId?: string): ChatMessage[] {
    let list = this.msgs.get(sessionId) ?? [];
    if (beforeId !== undefined) {
      const i = list.findIndex((m) => m.id === beforeId);
      list = i < 0 ? [] : list.slice(0, i);
    }
    return list.slice(-limit).map((m) => ({ ...m }));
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
  runningTurn(sessionId: string) {
    return this.runningTurns(sessionId)[0] ?? null;
  }
  runningTurns(sessionId?: string) {
    return [...this.turns.values()].filter((t) => t.state === "running" && (sessionId === undefined || t.sessionId === sessionId)).map((t) => ({ ...t }));
  }
  finish(turnId: string, state: "done" | "error", messages: ChatMessage[]) {
    const t = this.turns.get(turnId);
    if (!t || t.state !== "running") return false;
    t.state = state;
    this.msgs.set(t.sessionId, [...(this.msgs.get(t.sessionId) ?? []), ...messages]);
    return true;
  }
}
