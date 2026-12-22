import { createRequire } from "node:module";
import type { Report, ReportPatch } from "@mye/contracts";

/** Error envelope from the engine, or `engine_crash` if the wasm module trapped. */
export class EngineError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "EngineError";
  }
}

export interface OverallResult {
  overall: number;
  passesGate: boolean;
}
export interface ApplyPatchResult {
  report: Report;
  overallBefore: number;
  overallAfter: number;
  changed: string[];
}

interface Wasm {
  dispatch(json: string): string;
}
type Envelope = { ok: true; output: unknown } | { ok: false; error: { code: string; message: string } };

let wasm: Wasm | undefined;

/** Lazy, synchronous load of the wasm-bindgen nodejs build (src/ and dist/src/ differ in depth). */
function load(): Wasm {
  if (wasm) return wasm;
  const require = createRequire(import.meta.url);
  let last: unknown;
  for (const rel of ["../wasm/node/engine_wasm.js", "../../wasm/node/engine_wasm.js"]) {
    try {
      wasm = require(rel) as Wasm;
      return wasm;
    } catch (e) {
      last = e;
    }
  }
  throw new EngineError("engine_unavailable", `wasm build missing (run tools/build-wasm.sh): ${String(last)}`);
}

/** Call one engine op in-process. Throws EngineError on error envelopes or wasm traps. */
export function call<T>(op: string, input: unknown): T {
  const w = load();
  let env: Envelope;
  try {
    env = JSON.parse(w.dispatch(JSON.stringify({ op, input }))) as Envelope;
  } catch (e) {
    throw new EngineError("engine_crash", `${op}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!env.ok) throw new EngineError(env.error.code, env.error.message);
  return env.output as T;
}

/** Weighted overall score of the report's dimensions, and whether it clears the gate. */
export function overall(report: Pick<Report, "dimensions" | "gate">): OverallResult {
  const out = call<{ overall: number; verdict: string }>("score.overall", {
    dimensions: report.dimensions,
    ...(report.gate !== undefined ? { gate: report.gate } : {}),
  });
  return { overall: out.overall, passesGate: out.verdict === "go" };
}

export function applyPatch(report: Report, patch: ReportPatch): ApplyPatchResult {
  const out = call<{
    report: Report;
    diff: { changedDims: string[]; overallBefore: number; overallAfter: number };
  }>("score.applyPatch", { report, patch });
  return {
    report: out.report,
    overallBefore: out.diff.overallBefore,
    overallAfter: out.diff.overallAfter,
    changed: out.diff.changedDims,
  };
}
