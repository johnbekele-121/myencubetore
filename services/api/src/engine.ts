import type { Report, ReportPatch } from "@mye/contracts";
import * as wasm from "@mye/engine";

/** Engine ops used by the API. */
export interface ApplyPatchResult {
  report: Report;
  overallBefore: number;
  overallAfter: number;
  changed: string[]; // dimension keys whose score changed
}
export interface OverallResult {
  overall: number;
  passesGate: boolean;
}

export interface EngineClient {
  applyPatch(report: Report, patch: ReportPatch): Promise<ApplyPatchResult>;
  overall(report: Report): Promise<OverallResult>;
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
  async overall(report: Report): Promise<OverallResult> {
    return this.run(() => wasm.overall(report));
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
