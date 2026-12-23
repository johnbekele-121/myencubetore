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

const REL = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
export function relativeTime(iso: string, now: number = Date.now()): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "at an unknown time";
  const d = t - now;
  for (const [unit, ms] of [
    ["day", 86_400_000],
    ["hour", 3_600_000],
    ["minute", 60_000],
  ] as const)
    if (Math.abs(d) >= ms) return REL.format(Math.trunc(d / ms), unit);
  return "just now";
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
