// Chat pointers that survive a refresh: the session id per scope and the turn that was in flight.
// sessionStorage only, bounded, versioned keys. Holds ids and the text the user already sent; never keys or tokens.
const SESSIONS_KEY = "mye.v1.chat.sessions";
const TURN_KEY = "mye.v1.chat.turn";
const MAX_SCOPES = 20;
const MAX_SENT = 4000;
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;

export interface StoredTurn {
  turnId: string;
  sessionId: string;
  scope: string;
  sent: string;
}

export function loadSessions(): Record<string, string> {
  try {
    const raw: unknown = JSON.parse(sessionStorage.getItem(SESSIONS_KEY) ?? "{}");
    if (typeof raw !== "object" || raw === null) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) if (typeof v === "string" && ID.test(v) && k.length <= 64) out[k] = v;
    return out;
  } catch {
    return {};
  }
}

export function saveSessions(sessions: Record<string, string>): void {
  try {
    const entries = Object.entries(sessions).filter(([, v]) => ID.test(v)).slice(-MAX_SCOPES);
    if (entries.length === 0) sessionStorage.removeItem(SESSIONS_KEY);
    else sessionStorage.setItem(SESSIONS_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // storage unavailable: the pointer stays in memory
  }
}

export function loadTurn(): StoredTurn | null {
  try {
    const t: unknown = JSON.parse(sessionStorage.getItem(TURN_KEY) ?? "null");
    if (typeof t !== "object" || t === null) return null;
    const o = t as Record<string, unknown>;
    if (typeof o.turnId !== "string" || typeof o.sessionId !== "string" || typeof o.scope !== "string" || typeof o.sent !== "string") return null;
    return { turnId: o.turnId, sessionId: o.sessionId, scope: o.scope, sent: o.sent.slice(0, MAX_SENT) };
  } catch {
    return null;
  }
}

export function saveTurn(t: StoredTurn): void {
  try {
    sessionStorage.setItem(TURN_KEY, JSON.stringify({ ...t, sent: t.sent.slice(0, MAX_SENT) }));
  } catch {
    // ignore
  }
}

/** Remove the stored turn (only when it is this one, so a newer turn is never dropped). */
export function clearTurn(turnId: string): void {
  try {
    if (loadTurn()?.turnId === turnId) sessionStorage.removeItem(TURN_KEY);
  } catch {
    // ignore
  }
}
