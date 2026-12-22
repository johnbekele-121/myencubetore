import type { AnswerVerdict, Question, Report, ReportPatch } from "@mye/contracts";

/**
 * Trust-boundary rules for patches that come back from the answer evaluator. Pure.
 * - setAssumption: status only (no text), for an existing assumption that the asking persona tests
 *   (`testedBy`) or that the question itself references by id; "pass" only when the verdict is accepted.
 * - findings get deterministic ids per question and attempt, so a replayed patch collides as a duplicate.
 */
type Op = ReportPatch["ops"][number];
const FINDING_ID_BAD = /[^A-Za-z0-9_-]/g;

export function assumptionAllowed(report: Report, question: Pick<Question, "by" | "question" | "why">, verdict: AnswerVerdict["verdict"], op: { assumptionId: string; status: string; text?: string }): boolean {
  if (op.text !== undefined) return false;
  if (op.status === "pass" && verdict !== "accepted") return false;
  const a = report.assumptions.find((x) => x.id === op.assumptionId);
  if (!a) return false;
  if (a.testedBy?.includes(question.by)) return true;
  return `${question.question} ${question.why}`.split(/[^A-Za-z0-9]+/).includes(op.assumptionId);
}

export function sanitizeEvaluatorPatch(report: Report, question: Question, verdict: AnswerVerdict["verdict"], attempt: number, ops: ReportPatch["ops"]): { ops: Op[]; duplicates: string[]; rejected: string[] } {
  const qid = question.id.replace(FINDING_ID_BAD, "-").slice(0, 40);
  const taken = new Set(report.findings.map((f) => f.id));
  const duplicates: string[] = [];
  const rejected: string[] = [];
  let k = 0;
  const out: Op[] = [];
  for (const op of ops) {
    if (op.op === "addFinding") {
      const id = `f-${question.by}-a-${qid}-${attempt}-${k++}`;
      if (taken.has(id)) duplicates.push(id);
      out.push({ ...op, finding: { ...op.finding, id, founderInput: true } });
    } else if (op.op === "setAssumption") {
      if (assumptionAllowed(report, question, verdict, op)) out.push(op);
    } else {
      // Allow-list: the Q&A flow produces only addFinding and setAssumption.
      rejected.push(`${(op as { op: string }).op}: not permitted in founder-answer patches`);
    }
  }
  return { ops: out, duplicates, rejected };
}
