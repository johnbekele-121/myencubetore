import type { AnswerVerdict, Finding, Question, Report, Source } from "@mye/contracts";
import { assess } from "@mye/engine";
import type { ReportPdfInput } from "../src/pdf/report-pdf.js";

/** Generic synthetic data only. */
export const sources: Source[] = [
  { id: 11, title: "Food Donation Act, consolidated text", publisher: "Example Legislature", kind: "statute", url: "https://laws.example.org/food-donation?section=2(a)", quote: "Donors are not liable for good-faith donations of surplus food.", retrievedAt: "2026-11-02T10:00:00.000Z" },
  { id: 12, title: "Canteen market size study", publisher: "Example Research Institute", kind: "industry-data", url: "https://www.research.example.com/canteens.pdf", retrievedAt: "2026-10-20T08:30:00.000Z" },
  { id: 13, title: "Suspicious scheme source", publisher: "Nobody", kind: "docs", url: "javascript:alert(1)" },
  { id: 14, title: "Listed but never cited", publisher: "Example Press", kind: "research", url: "http://press.example.net/a", quote: "Unused excerpt text." },
];

const dims = [
  { key: "competition", label: "Competition", weight: 1.25, score: 6.5, owner: "intel" },
  { key: "customer_pull", label: "Customer pull", weight: 1, score: 4.5, owner: "customer" },
  { key: "regulatory", label: "Regulatory risk", weight: 1, score: 3, owner: "compliance", manual: true },
] as const;

export const findings: Finding[] = [
  { id: "finding:competition:0", persona: "intel", dimension: "competition", text: "Few direct rivals: two regional apps cover only retail surplus.", grounding: { kind: "cited", sourceIds: [12] } },
  { id: "finding:customer_pull:0", persona: "customer", dimension: "customer_pull", text: "Night staff skip meals when the canteen closes at ten.", grounding: { kind: "graph", nodeIds: ["node:private-7731", "node:private-9042"] } },
  { id: "finding:customer_pull:1", persona: "customer", dimension: "customer_pull", text: "Willingness to pay is unproven beyond a handful of interviews; treat the price point as soft.", grounding: { kind: "estimate", method: "Interview count times a conservative conversion range" } },
  { id: "finding:regulatory:0", persona: "compliance", dimension: "regulatory", text: "Liability can sit with the food business operator under the donation act and local hygiene rules.", grounding: { kind: "cited", sourceIds: [11, 12] } },
];

const q = (id: string, status: Question["status"], text: string, extra: Partial<Question> = {}): Question => ({
  id, ideaId: "shiftplate", by: "customer", dimension: "customer_pull", question: text, why: "Sizes the first pilot.", rubric: ["a", "b", "c", "d"], status, createdAt: "2026-12-22T00:00:00.000Z", ...extra,
});
const checks: AnswerVerdict["checks"] = [0, 1, 2, 3].map((i) => ({ check: `check ${i}`, passed: true, note: "ok" })) as AnswerVerdict["checks"];

export const questions: Question[] = [
  q("q1", "open", "How many night-shift staff does one hospital site have?"),
  q("q2", "accepted", "Already settled question", { by: "cfo", answer: { answer: "About forty staff on nights.\nTwo shifts overlap.", answeredAt: "2026-12-22T09:00:00.000Z", verdict: { questionId: "q2", checks, verdict: "accepted", summary: "Clear and specific." } } }),
  q("q3", "answered", "Which canteen operator runs the site?", { answer: { answer: "A contract caterer.", answeredAt: "2026-12-22T10:00:00.000Z" } }),
  q("q4", "rejected", "What is the weekly surplus volume?", { by: "cfo", answer: { answer: "Not sure, a lot.", answeredAt: "2026-12-22T11:00:00.000Z", verdict: { questionId: "q4", checks, verdict: "rejected", summary: "Too vague to use." } } }),
];

export const report: Report = {
  ideaId: "shiftplate",
  version: 3,
  scenario: { market: "PL", funding: "bootstrapped" },
  thesis: "Hospital canteens can sell end-of-shift surplus to night staff. The pilot needs one site and a simple pickup flow. Liability is the main open risk.",
  dimensions: dims.map((d) => ({ ...d })),
  findings,
  assumptions: [
    { id: "A1", text: "Liability can sit with the food business operator", status: "open", testedBy: ["compliance"] },
    { id: "A2", text: "Night staff will pay a small fee", status: "fail" },
  ],
  sources,
  gate: 6.5,
  createdAt: "2026-12-22T12:00:00.000Z",
};

export const input: ReportPdfInput = {
  ideaId: "shiftplate",
  raw: "Hospital canteen surplus for night-shift staff\nSecond line of detail.",
  report,
  assessment: assess(report),
  questions,
};

/** Many findings, long text, many sources and mixed scripts: layout stress. */
export function richInput(): ReportPdfInput {
  const many: Finding[] = [];
  const srcs: Source[] = [...sources];
  for (let i = 0; i < 30; i++) srcs.push({ id: 100 + i, title: `Reference document number ${i + 1} with a rather long descriptive title that wraps onto a second line`, publisher: "Example Publisher of Long Names", kind: "government-data", url: `https://data.example.org/datasets/reference-${i + 1}/download?format=csv&token=abcdefghijklmnopqrstuvwxyz0123456789`, quote: "A long supporting passage. ".repeat(20), retrievedAt: "2026-09-01T00:00:00.000Z" });
  for (const d of dims) {
    for (let i = 0; i < 14; i++) {
      const kind = i % 3;
      many.push({
        id: `finding:${d.key}:${i}`,
        persona: d.owner,
        dimension: d.key,
        text: i % 2 ? `${"A long finding that keeps going and going to test wrapping across several lines of the page. ".repeat(3)}Zażółć gęślą jaźń, price 12,50 zł or €3.` : `Short lead ${i}: the rest of the claim follows here in plain words.`,
        grounding: kind === 0 ? { kind: "cited", sourceIds: [100 + i, 100 + ((i + 7) % 30), 11] } : kind === 1 ? { kind: "graph", nodeIds: [`node:p-${i}`] } : { kind: "estimate", method: "Bottom-up estimate from site count, staff per site and an assumed take rate of a few percent" },
      });
    }
  }
  return {
    ...input,
    report: { ...report, findings: many, sources: srcs, thesis: report.thesis + " Привет мир. Ωmega check.", assumptions: Array.from({ length: 6 }, (_, i) => ({ id: `A${i + 1}`, text: `Assumption number ${i + 1} stated plainly but at some length so that it wraps around.`, status: (["open", "pass", "fail"] as const)[i % 3]! })) },
    questions: [...questions, ...Array.from({ length: 4 }, (_, i) => ({ ...questions[0]!, id: `qx${i}`, question: `Open question ${i + 2}: what do we still need to learn here?` })), { ...questions[1]!, id: "qlong", question: "Long answer question", answer: { answer: `${"A long founder answer sentence that keeps going. ".repeat(60)}`, answeredAt: "2026-12-22T09:00:00.000Z" } }],
  };
}
