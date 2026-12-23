import type { ChatMode, ChatTurnRequest } from "@mye/contracts";

export const MAX_MESSAGE_CHARS = 4000;

export const MODES: { id: ChatMode; label: string; hint: string }[] = [
  { id: "chat", label: "Chat", hint: "One answer, with your report as context." },
  { id: "agent", label: "Agent", hint: "One persona answers, using its tools." },
  { id: "multi", label: "Multi", hint: "Several personas answer side by side." },
  { id: "nav", label: "Navigator", hint: "Moves a cursor around the app. Anything that changes data asks you first." },
];

/** Three starting points per mode, shown while the conversation is empty. Generic: no idea content. */
export const PROMPTS: Record<ChatMode, readonly string[]> = {
  chat: ["Summarise the main risks in this report.", "What would raise the overall score the most?", "Which findings rest only on estimates?"],
  agent: ["What is the weakest assumption in this idea?", "Which evidence would change your verdict?", "What should I test first, and how?"],
  multi: ["Where do you disagree most about this idea?", "Rank the three biggest risks from your point of view.", "What would each of you need to see to say yes?"],
  nav: ["Open the report.", "Show me the build plan.", "Take me to settings."],
};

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
