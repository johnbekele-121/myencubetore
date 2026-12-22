import type { Report, ReportPatch } from "@mye/contracts";

/**
 * Enforces architecture principle 5: every added finding is grounded, and cited sources exist
 * (in the report or added by the same patch). Returns human-readable violations; empty = ok.
 */
/** Builder-graph node id format (packages/contracts/schemas/graph.schema.json). */
const GRAPH_NODE_ID = /^[a-z0-9_]{2,48}$/;

export function groundingViolations(report: Report, patch: ReportPatch): string[] {
  const persona = patch.author.kind === "persona";
  const sourceIds = new Set(report.sources.map((s) => s.id));
  const out: string[] = [];
  for (const op of patch.ops) {
    if (op.op !== "addSource") continue;
    // Persona-authored sources must carry the fetch evidence the agents' fetcher records (the snapshot cacheKey).
    // Without it the source (and its quote) could be fabricated, so it never counts as citable.
    if (persona && !(typeof op.source.cacheKey === "string" && op.source.cacheKey.trim().length > 0)) {
      out.push(`addSource ${op.source.id}: persona sources need fetch evidence (cacheKey)`);
      continue;
    }
    sourceIds.add(op.source.id);
  }
  for (const op of patch.ops) {
    if (op.op !== "addFinding") continue;
    const g = op.finding.grounding;
    if (g.kind === "cited") {
      const missing = g.sourceIds.filter((id) => !sourceIds.has(id));
      if (missing.length) out.push(`${op.finding.id}: cites unknown source(s) ${missing.join(", ")}`);
    } else if (g.kind === "graph" && g.nodeIds.length === 0) {
      out.push(`${op.finding.id}: graph grounding without node ids`);
    } else if (g.kind === "graph" && persona) {
      // Format check only: the API cannot see the Python profile store, so existence of the nodes is not verified here.
      const bad = g.nodeIds.filter((id) => !GRAPH_NODE_ID.test(id));
      if (bad.length) out.push(`${op.finding.id}: graph grounding has malformed node id(s) ${bad.join(", ").slice(0, 80)}`);
    } else if (g.kind === "estimate" && g.method.trim().length < 3) {
      out.push(`${op.finding.id}: estimate without a method`);
    }
  }
  if (patch.author.kind === "persona" && patch.ops.some((o) => o.op === "setScore" && o.manual)) {
    out.push("personas cannot set manual scores; use adjustScore with evidence");
  }
  return out;
}
