// Display formatting only (no score arithmetic).
import type { Finding, Source } from "@mye/contracts";

const REL = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
const STEPS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
];

/** "3 hours ago", "yesterday"; the exact timestamp belongs in `title`. */
export function relativeTime(iso: string, now: number = Date.now()): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "unknown time";
  const diff = t - now;
  for (const [unit, ms] of STEPS) if (Math.abs(diff) >= ms) return REL.format(Math.trunc(diff / ms), unit);
  return "just now";
}

export const ideaTitle = (raw: string): string => {
  const line = (raw.split("\n")[0] ?? "").trim();
  return line.length > 72 ? `${line.slice(0, 71).trimEnd()}…` : line || "Untitled idea";
};

export function domainOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

export type GroundingCounts = { cited: number; profile: number; estimate: number };
export function countGrounding(findings: Finding[]): GroundingCounts {
  const c: GroundingCounts = { cited: 0, profile: 0, estimate: 0 };
  for (const f of findings) {
    if (f.grounding.kind === "cited") c.cited += 1;
    else if (f.grounding.kind === "graph") c.profile += 1;
    else c.estimate += 1;
  }
  return c;
}

/** Persona ids that cite each source id. */
export function citedBy(findings: Finding[], sources: Source[]): Map<number, string[]> {
  const m = new Map<number, string[]>();
  for (const s of sources) m.set(s.id, []);
  for (const f of findings) {
    if (f.grounding.kind !== "cited") continue;
    for (const id of f.grounding.sourceIds) {
      const list = m.get(id);
      if (list && !list.includes(f.persona)) list.push(f.persona);
    }
  }
  return m;
}
