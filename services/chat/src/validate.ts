import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { schemas, type ChatTurnRequest } from "@mye/contracts";

/** Edge validator for POST /v1/chat/turns, compiled once from the contract schema. */
let compiled: ValidateFunction | undefined;

function get(): ValidateFunction {
  if (compiled) return compiled;
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats.default(ajv);
  for (const s of Object.values(schemas)) ajv.addSchema(s as object);
  const v = ajv.getSchema("https://myencubetore.dev/schemas/chat.schema.json#/$defs/ChatTurnRequest");
  if (!v) throw new Error("ChatTurnRequest schema not registered");
  compiled = v;
  return v;
}

export type Checked<T> = { ok: true; value: T } | { ok: false; violations: string[] };

export function checkTurnRequest(x: unknown): Checked<ChatTurnRequest> {
  const v = get();
  if (v(x)) return { ok: true, value: x as ChatTurnRequest };
  const violations = (v.errors ?? []).slice(0, 10).map((e) => `${e.instancePath || "/"} ${e.message ?? "invalid"}`.slice(0, 300));
  return { ok: false, violations: violations.length ? violations : ["invalid"] };
}

/** Persona ids, from the report schema (the single source). */
export const PERSONA_IDS: readonly string[] = (schemas.report as { $defs: { PersonaId: { enum: string[] } } }).$defs.PersonaId.enum;
