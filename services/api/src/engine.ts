import type { OverallOutput, Report, ReportPatch } from "@mye/contracts";
import * as wasm from "@mye/engine";

/** Engine ops used by the API. */
export interface ApplyPatchResult {
  report: Report;
  overallBefore: number;
  overallAfter: number;
  changed: string[]; // dimension keys whose score changed
}
/** Contract shape: overall over assessed dimensions only, plus verdict and assessed/total counts. */
export type { OverallOutput };

/** The gate is open only on a "go" verdict. */
export const passesGate = (o: Pick<OverallOutput, "verdict">): boolean => o.verdict === "go";

/** Message for a refused gate when too few dimensions were assessed. */
export const incompleteMessage = (o: Pick<OverallOutput, "assessed" | "total">): string =>
  `Report incomplete: ${o.assessed} of ${o.total} dimensions assessed. Re-run due diligence.`;

export interface EngineClient {
  applyPatch(report: Report, patch: ReportPatch): Promise<ApplyPatchResult>;
  overall(report: Report): Promise<OverallOutput>;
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

/** In-process engine: the Rust score engine compiled to WASM (@mye/engine). */
export class WasmEngineClient implements EngineClient {
  async applyPatch(report: Report, patch: ReportPatch): Promise<ApplyPatchResult> {
    return this.run(() => wasm.applyPatch(report, patch));
  }
  async overall(report: Report): Promise<OverallOutput> {
    return this.run(() => toOverallOutput(wasm.overall(report), report));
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

/**
 * Accept the engine's OverallOutput as is. An engine build that predates the assessed contract returns
 * `{overall, passesGate}`; derive the verdict and counts from the report so callers see one shape.
 */
function toOverallOutput(raw: unknown, report: Report): OverallOutput {
  const r = raw as Partial<OverallOutput> & { passesGate?: boolean };
  if (r.verdict !== undefined && r.assessed !== undefined && r.total !== undefined) return r as OverallOutput;
  const total = report.dimensions.length;
  return { overall: r.overall ?? 0, verdict: r.passesGate ? "go" : "conditional", assessed: total, total };
}
