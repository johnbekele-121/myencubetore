import type { Assessment, ConfidenceLevel, Report, ReportPatch, Verdict } from "@mye/contracts";
import * as wasm from "@mye/engine";

/** What `score.applyPatch` returns, with the before/after values the API stores and publishes. */
export interface ApplyPatchResult {
  report: Report;
  overallBefore: number;
  overallAfter: number;
  changed: string[]; // dimension keys whose score changed
  /** Assessment of the patched report: the single source of overall, verdict and confidence. */
  assessment: Assessment;
  verdictBefore: Verdict;
  confidenceBefore: ConfidenceLevel;
}

/** The gate is open only on a "go" verdict. */
export const passesGate = (o: Pick<Assessment, "verdict">): boolean => o.verdict === "go";

/** Message for a refused gate when too few dimensions were assessed. */
export const incompleteMessage = (o: Pick<Assessment, "assessed" | "total">): string =>
  `Report incomplete: ${o.assessed} of ${o.total} dimensions assessed. Re-run due diligence.`;

export interface EngineClient {
  applyPatch(report: Report, patch: ReportPatch): Promise<ApplyPatchResult>;
  /** Overall, confidence, dealbreakers and verdict of a report (`score.assess`). */
  assess(report: Report): Promise<Assessment>;
}

export class EngineError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "EngineError";
  }
}

interface RawApply {
  report: Report;
  diff: { changedDims: string[]; overallBefore: number; overallAfter: number; verdictBefore: Verdict; confidenceBefore: ConfidenceLevel };
  assessment: Assessment;
}

/** In-process engine: the Rust score engine compiled to WASM (@mye/engine). */
export class WasmEngineClient implements EngineClient {
  async applyPatch(report: Report, patch: ReportPatch): Promise<ApplyPatchResult> {
    return this.run(() => {
      const out = wasm.call<RawApply>("score.applyPatch", { report, patch });
      return {
        report: out.report,
        overallBefore: out.diff.overallBefore,
        overallAfter: out.diff.overallAfter,
        changed: out.diff.changedDims,
        assessment: out.assessment,
        verdictBefore: out.diff.verdictBefore,
        confidenceBefore: out.diff.confidenceBefore,
      };
    });
  }
  async assess(report: Report): Promise<Assessment> {
    return this.run(() => wasm.assess(report));
  }
  private run<T>(fn: () => T): T {
    try {
      return fn();
    } catch (e) {
      if (e instanceof wasm.EngineError) throw new EngineError(e.code, e.message);
      throw e;
    }
  }
}

export function defaultEngine(): EngineClient {
  return new WasmEngineClient();
}
