import type { ChatMessage, PersonaId, UiAction } from "@mye/contracts";
import { PERSONA_IDS } from "./validate.js";
import type { TurnRec } from "./store.js";

/** Event as stored by the relay (RunEvent plus seq); only the fields chat reads. */
export interface StoredEventLike {
  seq: number;
  type: string;
  [k: string]: unknown;
}

export const MAX_MESSAGE_CONTENT = 20_000;
const MAX_AGENTS = 16;
const MAX_ACTIONS = 20;

/**
 * Rebuilds a turn's answers from its stored run events: `text.delta` joined per agentId, `ui.action` steps
 * for the navigator, `agent.done {ok:false}` for personas that failed. Stateless, so it survives a restart.
 * run.error stores nothing (the stream already told the client).
 */
export function answersFromEvents(
  turn: Pick<TurnRec, "sessionId" | "mode">,
  events: Iterable<StoredEventLike>,
  newId: () => string,
  now: string,
): { state: "done" | "error"; messages: ChatMessage[] } {
  const text = new Map<string, string>();
  const failed = new Map<string, string>();
  const actions: UiAction[] = [];
  let state: "done" | "error" = "error";
  for (const e of events) {
    if (e.type === "text.delta" && typeof e.agentId === "string" && typeof e.text === "string") {
      if (!text.has(e.agentId) && text.size >= MAX_AGENTS) continue;
      const cur = text.get(e.agentId) ?? "";
      if (cur.length < MAX_MESSAGE_CONTENT) text.set(e.agentId, (cur + e.text).slice(0, MAX_MESSAGE_CONTENT));
    } else if (e.type === "agent.done" && e.ok === false && typeof e.agentId === "string") {
      failed.set(e.agentId, typeof e.error === "string" ? e.error.slice(0, 300) : "failed");
    } else if (e.type === "ui.action" && actions.length < MAX_ACTIONS && e.action && typeof e.action === "object") {
      actions.push(e.action as UiAction);
    } else if (e.type === "run.done") state = "done";
    else if (e.type === "run.error") state = "error";
  }
  if (state === "error") return { state, messages: [] };
  const messages: ChatMessage[] = [];
  const base = { sessionId: turn.sessionId, mode: turn.mode, createdAt: now };
  const agents = [...new Set([...text.keys(), ...failed.keys()])];
  for (const agentId of agents) {
    const content = text.get(agentId)?.trim() ?? "";
    if (agentId === "assistant") {
      if (content) messages.push({ id: newId(), role: "assistant", content, ...base });
    } else if (agentId === "navigator") {
      if (content || actions.length) messages.push({ id: newId(), role: "navigator", content, ...(actions.length ? { actions } : {}), ...base });
    } else if (PERSONA_IDS.includes(agentId)) {
      const body = content || (failed.has(agentId) ? `No answer: ${failed.get(agentId)}` : "");
      if (body) messages.push({ id: newId(), role: "persona", personaId: agentId as PersonaId, content: body, ...base });
    }
  }
  return { state, messages };
}
