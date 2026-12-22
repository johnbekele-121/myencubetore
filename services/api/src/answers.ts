import type { ReportPatch } from "@mye/contracts";

/** Founder answer to a persona's Q&A question. */
export interface AnswerInput {
  ideaId: string;
  questionId: string;
  text: string;
  baseVersion: number;
}

export interface AnswerVerdict {
  verdict: "convincing" | "partial" | "unconvincing";
  passed: boolean[]; // one per rubric criterion
  feedback: string;
  /** Score adjustment the asking persona proposes; applied through the normal patch path. */
  patch?: ReportPatch;
}

/**
 * Scores an answer against the question's rubric. The real implementation lives in services/agents
 * (the asking persona judges, score-engine bounds the delta). Not wired yet: the route answers 501.
 */
export interface AnswerEvaluator {
  evaluate(input: AnswerInput): Promise<AnswerVerdict>;
}
