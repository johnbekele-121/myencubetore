import type { ChatMode, ChatTurnRequest } from "@mye/contracts";

export const MAX_MESSAGE_CHARS = 4000;

export const MODES: { id: ChatMode; label: string; hint: string }[] = [
  { id: "chat", label: "Chat", hint: "One answer, with your report as context" },
  { id: "agent", label: "Ask a persona", hint: "One persona answers, with its tools" },
  { id: "multi", label: "Ask all", hint: "Several personas answer side by side" },
  { id: "nav", label: "Navigator", hint: "Shows you around the app with a cursor" },
];

export interface DraftTurn {
  mode: ChatMode;
  message: string;
  ideaId?: string | undefined;
  sessionId?: string | undefined;
  /** agent mode: one persona id, "" = auto */
  persona: string;
  /** multi mode: selected persona ids, empty = auto */
  personas: string[];
}

/** Builds the POST /v1/chat/turns body. An existing session already carries its idea. */
export function buildTurnRequest(d: DraftTurn): ChatTurnRequest {
  const personaIds = d.mode === "agent" ? (d.persona ? [d.persona] : []) : d.mode === "multi" ? d.personas : [];
  return {
    mode: d.mode,
    message: d.message,
    ...(d.sessionId ? { sessionId: d.sessionId } : d.ideaId ? { ideaId: d.ideaId } : {}),
    ...(personaIds.length > 0 ? { personaIds: personaIds as NonNullable<ChatTurnRequest["personaIds"]> } : {}),
  };
}
