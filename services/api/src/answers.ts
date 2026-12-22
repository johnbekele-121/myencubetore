import type { EvaluateAnswerRequest, EvaluateAnswerResponse } from "@mye/contracts";
import { checkEvaluation } from "./validate.js";

/**
 * Scores a founder's answer against the question's rubric. The real implementation lives in
 * services/agents (the asking persona judges on the fast tier); this is the Node side of
 * `POST /internal/answers/evaluate`.
 */
export interface AnswerEvaluator {
  evaluate(input: EvaluateAnswerRequest): Promise<EvaluateAnswerResponse>;
}

/** The evaluator could not produce a usable verdict (unreachable, error status or malformed reply). */
export class EvaluatorError extends Error {}

export interface HttpEvaluatorOptions {
  agentsUrl: string;
  internalToken: string | undefined;
  fetch?: typeof fetch;
  /** Python bounds the model call at 60 s; this is the outer limit. */
  timeoutMs?: number;
}

export function httpAnswerEvaluator(opts: HttpEvaluatorOptions): AnswerEvaluator {
  const doFetch = opts.fetch ?? fetch;
  const url = `${opts.agentsUrl.replace(/\/$/, "")}/internal/answers/evaluate`;
  return {
    async evaluate(input) {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (opts.internalToken) headers.authorization = `Bearer ${opts.internalToken}`;
      let res: Response;
      try {
        res = await doFetch(url, { method: "POST", headers, body: JSON.stringify(input), signal: AbortSignal.timeout(opts.timeoutMs ?? 90_000) });
      } catch {
        throw new EvaluatorError("answer evaluator unreachable");
      }
      if (!res.ok) {
        // Details go to the server log only (status and the upstream's short error string, never bodies or answers).
        let detail = "";
        try {
          const b = (await res.json()) as { error?: unknown };
          if (typeof b.error === "string") detail = b.error.slice(0, 120);
        } catch {
          /* no usable body */
        }
        console.warn(JSON.stringify({ level: "warn", msg: "answer evaluator error", status: res.status, detail }));
        throw new EvaluatorError(`answer evaluator returned ${res.status}`);
      }
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        throw new EvaluatorError("answer evaluator returned invalid JSON");
      }
      const checked = checkEvaluation(body);
      if (!checked.ok) throw new EvaluatorError(`answer evaluator returned an invalid verdict: ${checked.violations[0]}`);
      return checked.value;
    },
  };
}
