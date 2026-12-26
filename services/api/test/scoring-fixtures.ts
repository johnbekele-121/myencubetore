import type { Report, ReportPatch } from "@mye/contracts";

/** Made-up ideas only (cargo-bike rental, bakery surplus bread). No identity attributes. */

export const TOKEN = "fake-token-0000000000000000000000000000";
export const H = { authorization: `Bearer ${TOKEN}`, "x-mye-user": "u1", "content-type": "application/json" };

type Persona = "market" | "customer" | "intel" | "compliance" | "tech" | "bizdev" | "cfo" | "founder";
export const DIMS: { key: string; label: string; owner: Persona }[] = [
  { key: "market", label: "Market size", owner: "market" },
  { key: "problem", label: "Problem severity", owner: "customer" },
  { key: "customer", label: "Customer pull", owner: "customer" },
  { key: "competition", label: "Competition", owner: "intel" },
  { key: "regulatory", label: "Regulatory risk", owner: "compliance" },
  { key: "feasibility", label: "Feasibility", owner: "tech" },
  { key: "gtm", label: "Go-to-market", owner: "bizdev" },
  { key: "economics", label: "Unit economics", owner: "cfo" },
  { key: "founder", label: "Founder fit", owner: "founder" },
];

/** The skeleton the pipeline posts as version 1 (no scoringModel: the API stamps it). */
export const skeleton = (ideaId: string, funding: "bootstrapped" | "angel" | "vc" | "grant" = "bootstrapped"): Report => ({
  ideaId,
  version: 1,
  scenario: { market: "NL", funding },
  thesis: "Cargo bikes rented by the day let small shops deliver in dense city centres.",
  dimensions: DIMS.map((d) => ({ key: d.key, label: d.label, weight: 1, score: 5, owner: d.owner })),
  findings: [],
  assumptions: [],
  sources: [],
  gate: 6.5,
  createdAt: "2026-12-22T00:00:00.000Z",
});

export type Evidence = "cited" | "estimate";
export interface Scored {
  score: number;
  evidence: Evidence;
}

/**
 * The persona patches that score every dimension in `spec`, one per owner, in canonical order. Each adds one source (cited only),
 * one finding on the dimension and a setScore carrying rationale and evidence ids, the way the Python personas do.
 * `baseVersion` is filled by the caller.
 */
export function personaPatches(ideaId: string, spec: Record<string, Scored>): Omit<ReportPatch, "baseVersion">[] {
  const owners = [...new Set(DIMS.map((d) => d.owner))];
  let nextSource = 100;
  return owners.flatMap((owner) => {
    const mine = DIMS.filter((d) => d.owner === owner && spec[d.key]);
    if (!mine.length) return [];
    const ops: ReportPatch["ops"][number][] = [];
    for (const d of mine) {
      const s = spec[d.key]!;
      const fid = `f-${owner}-${d.key}`;
      if (s.evidence === "cited") {
        const sid = nextSource++;
        ops.push({ op: "addSource", source: { id: sid, title: `Reference for ${d.key}`, publisher: "Example Org", kind: "research", url: `https://example.org/${d.key}`, quote: "A supporting passage.", cacheKey: `cache-${d.key}` } });
        ops.push({ op: "addFinding", finding: { id: fid, persona: owner, dimension: d.key, text: `Cited fact about ${d.key}.`, grounding: owner === "founder" ? { kind: "graph", nodeIds: ["skill_logistics"] } : { kind: "cited", sourceIds: [sid] } } });
      } else {
        ops.push({ op: "addFinding", finding: { id: fid, persona: owner, dimension: d.key, text: `Estimate about ${d.key}.`, grounding: { kind: "estimate", method: "Rough bottom-up count from a handful of calls" } } });
      }
      ops.push({ op: "setScore", dimension: d.key, score: s.score, rationale: `Meets the band criteria for ${d.key} as described in the findings.`, evidenceIds: [fid], wouldChange: "A second independent source" });
    }
    return [{ ideaId, author: { kind: "persona" as const, id: owner, runId: "run-1" }, reason: `${owner} scores`, ops: ops as ReportPatch["ops"] }];
  });
}
