import type { Report, ReportDiff } from "@mye/contracts";

/** Pure comparison of two stored report versions. Values are copied, never recomputed. */
export function diffReports(
  from: { report: Report; overall: number },
  to: { report: Report; overall: number },
): Omit<ReportDiff, "ideaId" | "from" | "to"> {
  const a = from.report;
  const b = to.report;
  const aFindings = new Set(a.findings.map((f) => f.id));
  const bFindings = new Set(b.findings.map((f) => f.id));
  const aAssume = new Map(a.assumptions.map((x) => [x.id, x]));
  const bAssume = new Map(b.assumptions.map((x) => [x.id, x]));
  const aSources = new Set(a.sources.map((s) => s.id));
  const aDims = new Map(a.dimensions.map((d) => [d.key, d]));

  const scores: ReportDiff["scores"] = [];
  for (const d of b.dimensions) {
    const prev = aDims.get(d.key);
    const before = prev ? prev.score : null;
    if (before !== d.score) scores.push({ key: d.key, label: d.label, before, after: d.score });
  }
  for (const d of a.dimensions) {
    if (!b.dimensions.some((x) => x.key === d.key)) scores.push({ key: d.key, label: d.label, before: d.score, after: null });
  }

  const assumptionsChanged: ReportDiff["assumptionsChanged"] = [];
  for (const x of b.assumptions) {
    const prev = aAssume.get(x.id);
    if (prev && (prev.text !== x.text || prev.status !== x.status)) assumptionsChanged.push({ before: prev, after: x });
  }

  return {
    overall: { before: from.overall, after: to.overall },
    scores,
    findingsAdded: b.findings.filter((f) => !aFindings.has(f.id)),
    findingsRemoved: a.findings.filter((f) => !bFindings.has(f.id)),
    assumptionsAdded: b.assumptions.filter((x) => !aAssume.has(x.id)),
    assumptionsRemoved: a.assumptions.filter((x) => !bAssume.has(x.id)),
    assumptionsChanged,
    sourcesAdded: b.sources.filter((s) => !aSources.has(s.id)),
    thesisChanged: a.thesis !== b.thesis,
  };
}
