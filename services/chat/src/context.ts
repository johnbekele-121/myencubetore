import type { Report, ReportDigest } from "@mye/contracts";

const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

export interface IdeaContext {
  raw: string;
  stage: string;
  version: number;
  overall: number | null;
  report: Report | null;
}

/**
 * Bounded digest of the latest report for the models (a few KB; Python caps bodies at 64 KB; shape and limits: chat.schema.json ReportDigest). It carries the
 * numbers the report already holds; nothing is computed here. Free text in it is untrusted for the model.
 */
export function reportDigest(idea: IdeaContext): ReportDigest {
  const r = idea.report;
  const report: ReportDigest["report"] = { version: idea.version, ...(idea.overall !== null ? { overall: idea.overall } : {}) };
  if (r) {
    report.thesis = clip(r.thesis, 600);
    report.scenario = r.scenario;
    if (r.gate !== undefined) report.gate = r.gate;
    report.dimensions = r.dimensions.map((d) => ({ key: d.key, label: d.label, score: d.score, owner: d.owner }));
    report.findings = r.findings.slice(0, 15).map((f) => ({ id: f.id, persona: f.persona, ...(f.dimension ? { dimension: f.dimension } : {}), text: clip(f.text, 240), grounding: f.grounding.kind }));
    report.findingCount = r.findings.length;
    // maxItems 10 makes the generated type a tuple union; the slice enforces the bound
    report.openAssumptions = r.assumptions.filter((a) => a.status === "open").slice(0, 10).map((a) => ({ id: a.id, text: clip(a.text, 200) })) as NonNullable<ReportDigest["report"]["openAssumptions"]>;
  }
  return { ideaRaw: clip(idea.raw, 4000), stage: idea.stage, report };
}
