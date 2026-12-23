import type { DroppedCounts } from "../../api/client";

/** Category names come from the API as keys only; anything unexpected is shown as "other". Counts only, never text. */
export function droppedSummary(dropped: DroppedCounts): string {
  const parts: [string, number][] = [];
  let total = 0;
  for (const [k, v] of Object.entries(dropped)) {
    if (v === undefined || !Number.isFinite(v) || v <= 0) continue;
    total += v;
    parts.push([/^[a-z][a-z_ -]{0,23}$/.test(k) ? k : "other", v]);
  }
  if (total === 0) return "No sentences were dropped.";
  return `${total} ${total === 1 ? "sentence" : "sentences"} dropped: ${parts.map(([k, v]) => `${k} ${v}`).join(", ")}`;
}
