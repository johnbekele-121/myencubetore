import type { RunEvent } from "../gen/ts/events.js";

/** Event types this build understands. Consumers must ignore anything else (forward compatibility). */
export const KNOWN_EVENT_TYPES = [
  "run.started", "agent.started", "agent.done", "tool.call", "tool.result", "text.delta", "ui.action",
  "report.patch.proposed", "report.version.created", "run.done", "run.error",
] as const;
export type KnownEventType = (typeof KNOWN_EVENT_TYPES)[number];
export type EventOf<T extends KnownEventType> = Extract<RunEvent, { type: T }>;

const known = new Set<string>(KNOWN_EVENT_TYPES);
export const isKnownEvent = (e: { type: string }): e is RunEvent => known.has(e.type);

/** Minimal envelope check for anything arriving off the wire. */
export function isEnvelope(x: unknown): x is { runId: string; seq: number; ts: string; type: string } {
  if (typeof x !== "object" || x === null) return false;
  const o = x as Record<string, unknown>;
  return typeof o.runId === "string" && Number.isInteger(o.seq) && typeof o.ts === "string" && typeof o.type === "string";
}
