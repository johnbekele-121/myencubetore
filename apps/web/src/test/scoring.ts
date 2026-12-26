// Fixtures for the scoring model. Made-up idea (cargo-bike rental for city couriers) and a second one (bakery surplus bread).
// Assessments are produced by the real engine (`@mye/engine`, Node build), never typed by hand, so a fixture is
// always what the engine says about its report. Each scenario is checked in scoring.test.ts.
import { assess } from "@mye/engine";
import type { Assessment, Dimension, Finding, Report, Source } from "@mye/contracts";
import type { StoredVersion, VersionSummary } from "../api/client";
import { DIMENSION_DEFS, FIXTURE_IDEA_ID, makeSource } from "./fixtures";

export interface DimSpec {
  /** Rubric score; omit for a dimension that was not assessed. */
  score?: number;
  /** Distinct cited sources behind the score (0 = none, so low confidence). */
  sources?: number;
  /** Accepted founder answers on this dimension. */
  answers?: number;
  rationale?: string;
  wouldChange?: string;
}

export type Scenario = Partial<Record<(typeof DIMENSION_DEFS)[number]["key"], DimSpec>>;

const RATIONALE = (label: string) => `Example rationale for ${label}: couriers rent by the day and the numbers are stable.`;

/** A report whose dimensions, findings and sources follow `spec`. Dimensions missing from `spec` use `fallback`. */
export function scoredReport(spec: Scenario, opts: { fallback?: DimSpec; model?: 1 | 2; funding?: "bootstrapped" | "angel" | "vc" | "grant"; version?: number } = {}): Report {
  const fallback = opts.fallback ?? { score: 7, sources: 3 };
  const sources: Source[] = [];
  const findings: Finding[] = [];
  const dimensions: Dimension[] = DIMENSION_DEFS.map((def) => {
    const s = { ...fallback, ...(spec[def.key] ?? {}) };
    const ids: string[] = [];
    for (let i = 0; i < (s.sources ?? 0); i++) {
      const sid = sources.length + 1;
      sources.push(makeSource(sid));
      const id = `finding:${def.owner}:${findings.length}`;
      findings.push({ id, persona: def.owner, dimension: def.key, text: `Example finding ${id} about ${def.label}.`, grounding: { kind: "cited", sourceIds: [sid] } });
      ids.push(id);
    }
    for (let i = 0; i < (s.answers ?? 0); i++) {
      const id = `finding:${def.owner}:${findings.length}`;
      findings.push({
        id,
        persona: def.owner,
        dimension: def.key,
        text: `Example answer finding ${id}.`,
        grounding: { kind: "estimate", method: "Founder answer, accepted" },
        answer: { questionId: `q-${def.key}-${i}`, verdict: "accepted" },
      });
      ids.push(id);
    }
    const assessed = s.score !== undefined;
    return {
      key: def.key,
      label: def.label,
      weight: def.weight,
      owner: def.owner,
      score: s.score ?? 0,
      assessed,
      ...(assessed && opts.model !== 1 ? { rationale: s.rationale ?? RATIONALE(def.label), evidenceIds: ids, ...(s.wouldChange ? { wouldChange: s.wouldChange } : {}) } : {}),
    };
  });
  return {
    ideaId: FIXTURE_IDEA_ID,
    version: opts.version ?? 2,
    ...(opts.model === 1 ? {} : { scoringModel: 2 as const }),
    scenario: { market: "US", funding: opts.funding ?? "bootstrapped" },
    thesis: "Example thesis: couriers rent cargo bikes by the day instead of owning a van.",
    dimensions,
    findings,
    assumptions: [{ id: "A1", text: "Example assumption: couriers rent for at least three days a week", status: "open" }],
    sources,
    gate: 6.5,
    createdAt: "2026-01-02T00:00:00.000Z",
  };
}

export const assessmentOf = (report: Report): Assessment => assess(report);

/** A stored version as the single-version route returns it. `withAssessment: false` imitates an older server. */
export function storedFor(report: Report, opts: { withAssessment?: boolean } = {}): StoredVersion {
  const a = assessmentOf(report);
  const summary: VersionSummary = {
    version: report.version,
    author: "system:pipeline",
    reason: "Example reason",
    overall: a.overall,
    createdAt: "2026-01-02T00:00:00.000Z",
    ...(opts.withAssessment === false ? {} : { verdict: a.verdict, confidence: a.confidence, assessment: a }),
  };
  return { report, summary };
}

const ALL_HIGH: DimSpec = { score: 8, sources: 3 };

export const SCENARIOS = {
  /** Every dimension 8 with three sources: overall at or above the gate, every core dimension high. */
  go: () => scoredReport({}, { fallback: ALL_HIGH }),
  /** Every dimension 6 with one source: medium confidence, overall below the 6.5 gate and above the floor. */
  conditional: () => scoredReport({}, { fallback: { score: 6, sources: 1 } }),
  /** Customer pull 3 with two sources: a dealbreaker, even though the rest is strong. */
  dealbreaker: () => scoredReport({ customer: { score: 3, sources: 2 } }, { fallback: ALL_HIGH }),
  /** Every dimension 4 with one source: overall under the no-go floor, no dealbreaker (4 is above 3). */
  belowFloor: () => scoredReport({}, { fallback: { score: 4, sources: 1 } }),
  /** Strong scores and no cited sources at all: the evidence is too thin to decide. */
  needsEvidence: () => scoredReport({ market: { score: 8, sources: 2 }, gtm: { score: 8, sources: 1 } }, { fallback: { score: 8, sources: 0 } }),
  /** Two of nine dimensions assessed. */
  incomplete: () => scoredReport({ market: { score: 7, sources: 2 }, problem: { score: 7, sources: 2 } }, { fallback: {} }),
  /** Stored before the scoring model: no scoringModel, legacy verdict rules. */
  legacy: () => scoredReport({}, { fallback: { score: 7, sources: 1 }, model: 1 }),
} as const;
