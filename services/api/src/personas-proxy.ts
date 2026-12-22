import { Hono } from "hono";
import { SETTINGS_TIMEOUT_MS, SETTINGS_UPSTREAM_MAX_BYTES } from "./settings-proxy.js";

export interface PersonasProxyDeps {
  agentsUrl: string;
  internalToken: string | undefined;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** Reads the body up to the cap; undefined when larger. */
async function readCapped(r: Response): Promise<string | undefined> {
  const declared = Number(r.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > SETTINGS_UPSTREAM_MAX_BYTES) {
    await r.body?.cancel().catch(() => {});
    return undefined;
  }
  if (!r.body) return "";
  const reader = r.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > SETTINGS_UPSTREAM_MAX_BYTES) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const err = (status: number, error: string) =>
  new Response(JSON.stringify({ error }), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** GET /v1/personas: the static persona catalog from Python, cached in memory after the first success. */
export function personasProxy(deps: PersonasProxyDeps) {
  const app = new Hono();
  const doFetch = deps.fetch ?? fetch;
  const base = deps.agentsUrl.replace(/\/$/, "");
  const timeout = deps.timeoutMs ?? SETTINGS_TIMEOUT_MS;
  let cached: string | undefined;
  const ok = (text: string) => new Response(text, { status: 200, headers: { "content-type": "application/json", "cache-control": "max-age=300" } });

  app.get("/v1/personas", async () => {
    if (cached !== undefined) return ok(cached);
    const headers = new Headers();
    if (deps.internalToken) headers.set("authorization", `Bearer ${deps.internalToken}`);
    try {
      const r = await doFetch(`${base}/v1/personas`, { method: "GET", headers, signal: AbortSignal.timeout(timeout) });
      const text = await readCapped(r);
      if (text === undefined) return err(502, "bad upstream response");
      if (r.status !== 200) return err(502, "bad upstream response");
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return err(502, "bad upstream response");
      }
      if (!Array.isArray(parsed)) return err(502, "bad upstream response");
      cached = text;
      return ok(text);
    } catch (e) {
      if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) return err(504, "agents timeout");
      return err(503, "agents unavailable");
    }
  });
  return app;
}
