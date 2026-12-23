// Session and turn lifecycle of the chat panel as a pure reducer: loading a session, starting and ending a turn
// and scope changes are events, not effect chains. The panel keeps effects only for real external sync
// (URL, storage, the run stream, fetching saved messages, scroll).
import type { ChatMessage, ChatMode } from "@mye/contracts";
import { loadSessions, loadTurn, type StoredTurn } from "./persist";

export interface Turn {
  turnId: string;
  sessionId: string;
  scope: string;
  mode: ChatMode;
  sent: string;
  /** Saved messages were reloaded after the run ended: the live view gives way to them. */
  settled: boolean;
}

export interface ChatState {
  /** Session pointer per scope (idea id, or "" for no idea). */
  sessions: Record<string, string>;
  /** A turn that was running when the page went away: shown as interrupted (the server may have finished it). */
  interrupted: StoredTurn | null;
  turn: Turn | null;
  messages: ChatMessage[];
  loadError: string | undefined;
  /** Screen reader text for the turn lifecycle: set at turn start and completion only, never per streamed delta. */
  announcement: string;
}

export type ChatEvent =
  /** The URL's ?session= changed (back/forward, pasted link) while no turn is running. */
  | { type: "url-session"; scope: string; param: string }
  /** The user picked a session ("" = new session). */
  | { type: "session-picked"; scope: string; id: string }
  | { type: "turn-accepted"; turn: Turn }
  /** The run ended and the saved messages were reloaded: replaces the list and ends the live view in one step. */
  | { type: "turn-reloaded"; turnId: string; messages: ChatMessage[] }
  | { type: "turn-settled"; turnId: string }
  /** The route moved to another scope: a finished turn's suggestions and steps are stale. */
  | { type: "scope-changed" }
  | { type: "interrupted-dismissed" }
  | { type: "messages-loaded"; messages: ChatMessage[] }
  | { type: "messages-cleared" }
  | { type: "load-failed"; error: string };

/** Saved messages are keyed by id: a list can never show the same message twice. */
const uniqueById = (list: ChatMessage[]): ChatMessage[] => {
  const seen = new Set<string>();
  return list.filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)));
};

export function initChatState(arg: { sessionParam: string; routeScope: string }): ChatState {
  const stored = loadSessions();
  const t = loadTurn();
  return {
    sessions: arg.sessionParam ? { ...stored, [arg.routeScope]: arg.sessionParam } : stored,
    interrupted: t && t.scope === arg.routeScope ? t : null,
    turn: null,
    messages: [],
    loadError: undefined,
    announcement: "",
  };
}

export function chatReducer(s: ChatState, e: ChatEvent): ChatState {
  switch (e.type) {
    case "url-session": {
      const { [e.scope]: _drop, ...rest } = s.sessions;
      return { ...s, sessions: e.param ? { ...rest, [e.scope]: e.param } : rest };
    }
    case "session-picked": {
      const sessions = { ...s.sessions };
      if (e.id) sessions[e.scope] = e.id;
      else delete sessions[e.scope];
      return { ...s, sessions, turn: null, interrupted: null, announcement: "" };
    }
    case "turn-accepted":
      return {
        ...s,
        sessions: { ...s.sessions, [e.turn.scope]: e.turn.sessionId },
        turn: e.turn,
        interrupted: null,
        announcement: "The assistant is responding.",
      };
    case "turn-reloaded": {
      const messages = uniqueById(e.messages);
      if (!s.turn || s.turn.turnId !== e.turnId) return { ...s, messages, loadError: undefined };
      return { ...s, messages, loadError: undefined, turn: { ...s.turn, settled: true }, announcement: "Response complete." };
    }
    case "turn-settled":
      if (!s.turn || s.turn.turnId !== e.turnId || s.turn.settled) return s;
      return { ...s, turn: { ...s.turn, settled: true }, announcement: "Response complete." };
    case "scope-changed":
      return s.turn?.settled ? { ...s, turn: null, announcement: "" } : s;
    case "interrupted-dismissed":
      return s.interrupted ? { ...s, interrupted: null } : s;
    case "messages-loaded":
      return { ...s, messages: uniqueById(e.messages), loadError: undefined };
    case "messages-cleared":
      return { ...s, messages: [], loadError: undefined };
    case "load-failed":
      return { ...s, loadError: e.error };
  }
}
