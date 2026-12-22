import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { schemas, type InternalEventBatch, type RunEvent, type RunStartRequest } from "@mye/contracts";

/** Schema validators compiled once at first use. All contract schemas are registered so cross-file $refs resolve. */
let compiled: { event: ValidateFunction; start: ValidateFunction; batch: ValidateFunction } | undefined;

function get() {
  if (compiled) return compiled;
  const ajv = new Ajv2020({ allErrors: false, strict: false });
  addFormats.default(ajv);
  for (const s of Object.values(schemas)) ajv.addSchema(s as object);
  const base = "https://myencubetore.dev/schemas";
  const need = (ref: string) => {
    const v = ajv.getSchema(ref);
    if (!v) throw new Error(`schema ${ref} not registered`);
    return v;
  };
  compiled = {
    event: need(`${base}/events.schema.json`),
    start: need(`${base}/runs.schema.json#/$defs/RunStartRequest`),
    batch: need(`${base}/runs.schema.json#/$defs/InternalEventBatch`),
  };
  return compiled;
}

export type Checked<T> = { ok: true; value: T } | { ok: false; error: string };

function run<T>(v: ValidateFunction, x: unknown): Checked<T> {
  if (v(x)) return { ok: true, value: x as T };
  const e = v.errors?.[0];
  return { ok: false, error: e ? `${e.instancePath || "/"} ${e.message ?? "invalid"}`.slice(0, 300) : "invalid" };
}

export const validateRunEvent = (x: unknown): Checked<RunEvent> => run(get().event, x);
export const validateRunStart = (x: unknown): Checked<RunStartRequest> => run(get().start, x);
/** Shape-only check of `{events: unknown[]}`; per-event validation is separate so the caller can report the index. */
export const validateEventBatchShape = (x: unknown): x is { events: unknown[] } =>
  typeof x === "object" && x !== null && Array.isArray((x as { events?: unknown }).events) && (x as { events: unknown[] }).events.length >= 1 && (x as { events: unknown[] }).events.length <= 500;
export type { InternalEventBatch };
