import type { Report, ReportPatch } from "@mye/contracts";
import { EngineError, type EngineClient } from "../src/engine.js";
import type { Repo } from "../src/repo.js";

export const report1: Report = {
  ideaId: "shiftplate",
  version: 1,
  scenario: { market: "US", funding: "bootstrapped" },
  thesis: "Hospital canteens sell end-of-shift surplus to night staff.",
  dimensions: [
    { key: "competition", label: "Competition", weight: 1.25, score: 6.5, owner: "intel" },
    { key: "regulatory", label: "Regulatory risk", weight: 1, score: 5.5, owner: "compliance" },
  ],
  findings: [],
  assumptions: [{ id: "A4", text: "Liability can sit with the food business operator", status: "open" }],
  sources: [{ id: 5, title: "Bill Emerson Good Samaritan Food Donation Act", publisher: "Cornell LII", kind: "statute", url: "https://www.law.cornell.edu/uscode/text/42/1791" }],
  gate: 6.5,
  createdAt: "2026-12-22T00:00:00.000Z",
};

export const patch = (ops: ReportPatch["ops"], baseVersion = 1): ReportPatch => ({
  ideaId: "shiftplate",
  baseVersion,
  author: { kind: "persona", id: "compliance", runId: "run-1" },
  reason: "test",
  ops,
});

/** Stand-in for score-engine: applies the ops the tests use and computes a weighted mean. */
export const fakeEngine: EngineClient = {
  async overall(r) {
    const o = mean(r);
    const total = r.dimensions.length;
    const assessed = r.dimensions.filter((d) => d.assessed !== false).length;
    const verdict = assessed < Math.ceil((total * 3) / 4) ? "incomplete" : o >= (r.gate ?? 6.5) ? "go" : "conditional";
    return { overall: o, verdict, assessed, total };
  },
  async applyPatch(r, p) {
    const next: Report = structuredClone(r);
    for (const op of p.ops) {
      if (op.op === "addFinding") next.findings.push(op.finding);
      if (op.op === "setThesis") next.thesis = op.thesis;
      if (op.op === "setAssumption") {
        const existing = next.assumptions.find((a) => a.id === op.assumptionId);
        if (existing) {
          existing.status = op.status;
          if (op.text !== undefined) existing.text = op.text;
        } else {
          if (op.text === undefined) throw new EngineError("validation", `setAssumption ${op.assumptionId}: text required to create`);
          next.assumptions.push({ id: op.assumptionId, text: op.text, status: op.status });
        }
      }
      if (op.op === "adjustScore")
        next.dimensions.forEach((d) => {
          if (d.key === op.dimension) {
            d.score += op.delta;
            d.assessed = true;
          }
        });
    }
    const changed = next.dimensions.filter((d, i) => d.score !== r.dimensions[i]?.score).map((d) => d.key);
    return { report: next, overallBefore: mean(r), overallAfter: mean(next), changed };
  },
};

/** Weighted mean over assessed dimensions only (absent flag = assessed); 0 when none. */
function mean(r: Report) {
  const ds = r.dimensions.filter((d) => d.assessed !== false);
  const w = ds.reduce((a, d) => a + d.weight, 0);
  return w === 0 ? 0 : ds.reduce((a, d) => a + d.score * d.weight, 0) / w;
}

/** Store `r` as version 1 exactly as given (the HTTP route forces every dimension to unassessed). */
export async function seedReport(repo: Repo, userId: string, r: Report, overall = 0): Promise<void> {
  await repo.appendVersion(userId, r.ideaId, { report: { ...r, version: 1 }, summary: { version: 1, author: "system:pipeline", reason: "Initial report", overall, createdAt: r.createdAt } });
}
