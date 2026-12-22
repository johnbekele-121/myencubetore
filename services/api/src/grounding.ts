import type { Report, ReportPatch } from "@mye/contracts";

/**
 * Enforces architecture principle 5: every added finding is grounded, and cited sources exist
 * (in the report or added by the same patch). Returns human-readable violations; empty = ok.
 */
export function groundingViolations(report: Report, patch: ReportPatch): string[] {
  const sourceIds = new Set(report.sources.map((s) => s.id));
  for (const op of patch.ops) if (op.op === "addSource") sourceIds.add(op.source.id);
  const out: string[] = [];
  for (const op of patch.ops) {
    if (op.op !== "addFinding") continue;
    const g = op.finding.grounding;
    if (g.kind === "cited") {
      const missing = g.sourceIds.filter((id) => !sourceIds.has(id));
      if (missing.length) out.push(`${op.finding.id}: cites unknown source(s) ${missing.join(", ")}`);
    } else if (g.kind === "graph" && g.nodeIds.length === 0) {
      out.push(`${op.finding.id}: graph grounding without node ids`);
    } else if (g.kind === "estimate" && g.method.trim().length < 3) {
      out.push(`${op.finding.id}: estimate without a method`);
    }
  }
  if (patch.author.kind === "persona" && patch.ops.some((o) => o.op === "setScore" && o.manual)) {
    out.push("personas cannot set manual scores; use adjustScore with evidence");
  }
  return out;
}
