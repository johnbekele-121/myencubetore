import type { Finding, Report } from "@mye/contracts";
import { DIMS, skeleton } from "./scoring-fixtures.js";

/** A model-2 report with every dimension scored, `per` findings each and a long rationale. */
export function longReport(per: number, score: (k: string) => number = () => 8, rationaleWords = 90): Report {
  const base = skeleton("cargobike");
  const findings: Finding[] = DIMS.flatMap((d) =>
    Array.from({ length: per }, (_, i) => ({
      id: `f-${d.owner}-${d.key}-${i}`,
      persona: d.owner,
      dimension: d.key,
      text: `Finding ${i} on ${d.key}: ${"a long claim about the idea that keeps going over several lines ".repeat(3)}`,
      grounding: i % 2 ? { kind: "estimate" as const, method: "Bottom-up count from a few calls and a public list" } : { kind: "cited" as const, sourceIds: [1] },
    })),
  );
  return {
    ...base,
    scoringModel: 2,
    thesis: "Cargo bikes rented by the day let small shops deliver in dense city centres. A pilot needs two shops. The main risk is theft.",
    sources: [{ id: 1, title: "Reference", publisher: "Example Org", kind: "research", url: "https://example.org/a", quote: "A passage." }],
    findings,
    assumptions: Array.from({ length: 6 }, (_, i) => ({ id: `A${i + 1}`, text: `Assumption ${i + 1} stated at some length so that it wraps over a couple of lines of the page.`, status: "open" as const })),
    dimensions: base.dimensions.map((d) => ({
      ...d,
      assessed: true,
      score: score(d.key),
      rationale: Array.from({ length: rationaleWords }, (_, i) => `word${i % 7}`).join(" "),
      wouldChange: "A second independent source that confirms the count",
      evidenceIds: per ? [`f-${d.owner}-${d.key}-0`] : [],
    })),
  };
}

