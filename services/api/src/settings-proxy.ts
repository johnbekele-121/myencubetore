import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { schemas } from "@mye/contracts";
import { problem } from "./relay/routes.js";

export const SETTINGS_BODY_LIMIT = 64 * 1024;
export const SETTINGS_TIMEOUT_MS = 10_000;
export const SETTINGS_TEST_TIMEOUT_MS = 20_000;
const ID = /^[a-z0-9-]{2,32}$/;
const SETTINGS_ID = "https://myencubetore.dev/schemas/settings.schema.json";
const MAX_REPORTED = 10;

export interface SettingsProxyDeps {
  /** Base URL of the Python agents server. */
  agentsUrl: string;
  internalToken: string | undefined;
  fetch?: typeof fetch;
  timeoutMs?: number;
  testTimeoutMs?: number;
}

type Def = "ProviderWrite" | "TierMap" | "Limits" | "SearchWrite";
let validators: Record<Def, ValidateFunction> | undefined;
function getValidators(): Record<Def, ValidateFunction> {
  if (validators) return validators;
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats.default(ajv);
  for (const s of Object.values(schemas)) ajv.addSchema(s as object);
  const need = (d: Def) => {
    const v = ajv.getSchema(`${SETTINGS_ID}#/$defs/${d}`);
    if (!v) throw new Error(`settings def ${d} not registered`);
    return v;
  };
  validators = { ProviderWrite: need("ProviderWrite"), TierMap: need("TierMap"), Limits: need("Limits"), SearchWrite: need("SearchWrite") };
  return validators;
}

const noStore = (r: Response): Response => {
  r.headers.set("cache-control", "no-store");
  return r;
};
const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/**
 * Proxies the Python settings API through the single Node origin. Write bodies are validated against the
 * contract $defs first; bodies (which may carry apiKey) are never logged.
 */
export function settingsProxy(deps: SettingsProxyDeps) {
  const app = new Hono();
  const doFetch = deps.fetch ?? fetch;
  const base = deps.agentsUrl.replace(/\/$/, "");
  const tooLarge = bodyLimit({ maxSize: SETTINGS_BODY_LIMIT, onError: () => noStore(problem(413, "payload too large")) });

  const forward = async (method: string, path: string, body: string | undefined, timeoutMs: number): Promise<Response> => {
    const headers = new Headers();
    if (deps.internalToken) headers.set("authorization", `Bearer ${deps.internalToken}`);
    if (body !== undefined) headers.set("content-type", "application/json");
    try {
      const r = await doFetch(`${base}${path}`, { method, headers, ...(body !== undefined ? { body } : {}), signal: AbortSignal.timeout(timeoutMs) });
      const text = await r.text();
      return noStore(new Response(text, { status: r.status, headers: { "content-type": r.headers.get("content-type") ?? "application/json" } }));
    } catch (e) {
      if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) return noStore(json(504, { error: "agents_timeout" }));
      return noStore(json(503, { error: "agents_unavailable" }));
    }
  };

  const timeout = deps.timeoutMs ?? SETTINGS_TIMEOUT_MS;
  const testTimeout = deps.testTimeoutMs ?? SETTINGS_TEST_TIMEOUT_MS;

  const validated = async (c: Context, def: Def): Promise<{ body: string } | Response> => {
    let parsed: unknown;
    let raw: string;
    try {
      raw = await c.req.text();
      parsed = JSON.parse(raw);
    } catch {
      return noStore(problem(400, "body must be JSON"));
    }
    const v = getValidators()[def];
    if (!v(parsed)) {
      const violations = (v.errors ?? []).slice(0, MAX_REPORTED).map((e) => `${e.instancePath || "/"} ${e.message ?? "invalid"}`.slice(0, 300));
      return noStore(problem(400, "invalid request", { violations: violations.length ? violations : ["invalid"] }));
    }
    return { body: raw };
  };
  const idOk = (c: Context): string | Response => {
    const id = c.req.param("id") ?? "";
    return ID.test(id) ? id : noStore(problem(400, "invalid provider id"));
  };
  const writeRoute = (method: "POST" | "PUT", path: string, def: Def, target: (c: Context) => string | Response) => {
    const handler = async (c: Context) => {
      const t = target(c);
      if (t instanceof Response) return t;
      const v = await validated(c, def);
      if (v instanceof Response) return v;
      return forward(method, t, v.body, timeout);
    };
    if (method === "POST") app.post(path, tooLarge, handler);
    else app.put(path, tooLarge, handler);
  };

  app.get("/v1/settings", () => forward("GET", "/v1/settings", undefined, timeout));
  writeRoute("POST", "/v1/settings/providers", "ProviderWrite", () => "/v1/settings/providers");
  writeRoute("PUT", "/v1/settings/providers/:id", "ProviderWrite", (c) => {
    const id = idOk(c);
    return typeof id === "string" ? `/v1/settings/providers/${id}` : id;
  });
  app.delete("/v1/settings/providers/:id", (c) => {
    const id = idOk(c);
    return typeof id === "string" ? forward("DELETE", `/v1/settings/providers/${id}`, undefined, timeout) : id;
  });
  app.post("/v1/settings/providers/:id/test", (c) => {
    const id = idOk(c);
    return typeof id === "string" ? forward("POST", `/v1/settings/providers/${id}/test`, undefined, testTimeout) : id;
  });
  writeRoute("PUT", "/v1/settings/tiers", "TierMap", () => "/v1/settings/tiers");
  writeRoute("PUT", "/v1/settings/limits", "Limits", () => "/v1/settings/limits");
  writeRoute("PUT", "/v1/settings/search", "SearchWrite", () => "/v1/settings/search");

  return app;
}
