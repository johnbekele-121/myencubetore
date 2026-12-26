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
  const dimensionKey = resolveDimensionKey(question, report).dimensionKey;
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
      // `answer` links the finding to this question; only accepted or partial answers carry it (it raises confidence through the engine).
      // Whatever the evaluator sent is replaced: the API alone decides.
      const { answer: _evaluatorAnswer, ...finding } = op.finding;
      // The evaluator's text read the founder's answer, so it never chooses where an accepted answer counts: the question's own
      // dimension is used. Without one, the finding is stored unstamped (it counts as evidence nowhere).
      const stamped = dimensionKey !== undefined && (verdict === "accepted" || verdict === "partial");
      out.push({ ...op, finding: { ...finding, ...(stamped ? { dimension: dimensionKey } : {}), id, founderInput: true, ...(stamped ? { answer: { questionId: question.id, verdict } } : {}) } });
    } else if (op.op === "setAssumption") {
      if (assumptionAllowed(report, question, verdict, op)) out.push(op);
    } else {
      // Allow-list: the Q&A flow produces only addFinding and setAssumption.
      rejected.push(`${(op as { op: string }).op}: not permitted in founder-answer patches`);
    }
  }
  return { ops: out, duplicates, rejected };
}

/**
 * The question with its `dimensionKey`. Questions stored before the key existed fall back to the single dimension
 * whose owner is the asking persona; none or several: the key stays absent (no re-score).
 */
export function resolveDimensionKey(question: Question, report: Report | undefined): Question {
  if (question.dimensionKey !== undefined || !report) return question;
  const owned = report.dimensions.filter((d) => d.owner === question.by);
  return owned.length === 1 ? { ...question, dimensionKey: owned[0]!.key } : question;
}
