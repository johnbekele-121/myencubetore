// Formatting only: no arithmetic on tokens or cost.
import type { RunTotals } from "../../state/runStore";

export const formatTokens = (n: number): string => n.toLocaleString("en-US");

export const formatCost = (t: Pick<RunTotals, "costUsd" | "costKnown">): string => (t.costKnown ? `$${t.costUsd.toFixed(4)}` : "cost unknown");

export const formatDuration = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

/** Wall-clock span between two ISO timestamps, e.g. "1 min 2 s". */
export function formatElapsed(startIso: string, endIso: string): string | undefined {
  const a = Date.parse(startIso);
  const b = Date.parse(endIso);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return undefined;
  const s = Math.round((b - a) / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

export const WAVE_NAMES: Record<number, string> = {
  0: "intake",
  1: "research",
  2: "analysis",
  3: "review",
  4: "verdict",
};

/** Last non-empty line of streamed text, for the row's activity column. */
export function lastLine(text: string): string {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = (lines[i] ?? "").trim();
    if (l) return l.length > 160 ? l.slice(-160) : l;
  }
  return "";
}
