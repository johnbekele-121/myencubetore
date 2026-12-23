import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { schemas, type AnswerRequest, type IdeaDigest, type IdeaUpdate, type EvaluateAnswerResponse, type Report, type ReportPatch } from "@mye/contracts";

/** Edge validators for api request bodies, compiled once at first use from the contract schemas. */
const BASE = "https://myencubetore.dev/schemas";
let compiled: { patch: ValidateFunction; report: ValidateFunction; answer: ValidateFunction; evaluation: ValidateFunction; digest: ValidateFunction; ideaUpdate: ValidateFunction } | undefined;

function get() {
  if (compiled) return compiled;
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats.default(ajv);
  for (const s of Object.values(schemas)) ajv.addSchema(s as object);
  const need = (ref: string) => {
    const v = ajv.getSchema(ref);
    if (!v) throw new Error(`schema ${ref} not registered`);
    return v;
  };
  compiled = {
    patch: need(`${BASE}/patch.schema.json`),
    report: need(`${BASE}/report.schema.json`),
    answer: need(`${BASE}/qa.schema.json#/$defs/AnswerRequest`),
    evaluation: need(`${BASE}/qa.schema.json#/$defs/EvaluateAnswerResponse`),
    digest: need(`${BASE}/ideas.schema.json#/$defs/IdeaDigest`),
    ideaUpdate: need(`${BASE}/ideas.schema.json#/$defs/IdeaUpdate`),
  };
  return compiled;
}

const MAX_REPORTED = 10;

export type Checked<T> = { ok: true; value: T } | { ok: false; violations: string[] };

function run<T>(v: ValidateFunction, x: unknown): Checked<T> {
  if (v(x)) return { ok: true, value: x as T };
  const violations = (v.errors ?? []).slice(0, MAX_REPORTED).map((e) => `${e.instancePath || "/"} ${e.message ?? "invalid"}`.slice(0, 300));
  return { ok: false, violations: violations.length ? violations : ["invalid"] };
}

export const checkPatch = (x: unknown): Checked<ReportPatch> => run(get().patch, x);
export const checkReport = (x: unknown): Checked<Report> => run(get().report, x);
export const checkAnswerRequest = (x: unknown): Checked<AnswerRequest> => run(get().answer, x);
export const checkEvaluation = (x: unknown): Checked<EvaluateAnswerResponse> => run(get().evaluation, x);
export const checkIdeaDigest = (x: unknown): Checked<IdeaDigest> => run(get().digest, x);
export const checkIdeaUpdate = (x: unknown): Checked<IdeaUpdate> => run(get().ideaUpdate, x);
