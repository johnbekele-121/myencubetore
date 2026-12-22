// Lazy browser loader for the engine WASM (`score.overall`). Dynamic imports keep it out of the main bundle:
// the wasm-bindgen glue and the .wasm file are separate chunks/assets, fetched on first use only.
// The client never computes scores itself: this calls the engine and returns what it says.
import type { Dimension } from "@mye/contracts";

export interface OverallPreview {
  overall: number;
  passesGate: boolean;
}

interface Glue {
  default: (arg: { module_or_path: string }) => Promise<unknown>;
  dispatch: (json: string) => string;
}

let loading: Promise<Glue> | undefined;

function load(): Promise<Glue> {
  loading ??= (async () => {
    const [glue, wasm] = await Promise.all([import("@mye/engine/wasm/web/engine_wasm.js"), import("@mye/engine/wasm/web/engine_wasm_bg.wasm?url")]);
    await glue.default({ module_or_path: wasm.default });
    return glue as unknown as Glue;
  })();
  // a failed load may be retried on the next call
  loading.catch(() => {
    loading = undefined;
  });
  return loading;
}

/** Engine `score.overall` for the given dimensions (and gate). Rejects if the WASM cannot load or the engine errors. */
export async function previewOverall(input: { dimensions: Dimension[]; gate?: number }): Promise<OverallPreview> {
  const glue = await load();
  const env = JSON.parse(glue.dispatch(JSON.stringify({ op: "score.overall", input: { dimensions: input.dimensions, ...(input.gate !== undefined ? { gate: input.gate } : {}) } }))) as
    | { ok: true; output: { overall: number; verdict: string } }
    | { ok: false; error: { code: string; message: string } };
  if (!env.ok) throw new Error(env.error.message);
  return { overall: env.output.overall, passesGate: env.output.verdict === "go" };
}
