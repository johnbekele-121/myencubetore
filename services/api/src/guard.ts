import type { MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { isInternal } from "./auth.js";
import { problem } from "./relay/routes.js";

export const DEFAULT_BODY_LIMIT = 256 * 1024;
export const VERSION_BODY_LIMIT = 4 * 1024 * 1024;

export interface GuardOptions {
  /** The actual listening port (a getter, because port 0 resolves only after listen). */
  port: () => number;
  internalToken: string | undefined;
  /** Extra browser origin allowed to call the api, e.g. the Vite dev server (MYE_DEV_ORIGIN). */
  devOrigin?: string | undefined;
}

/**
 * Cross-site and DNS-rebinding protection for the loopback server. No CORS headers are ever sent.
 * - Host must be 127.0.0.1:<port> or localhost:<port> (421), also for internal callers.
 * - Non-GET/HEAD/OPTIONS need a JSON content-type (415), which forces a CORS preflight for browsers.
 * - Origin, when present, must be our own (or MYE_DEV_ORIGIN) (403); Sec-Fetch-Site cross-site/same-site is refused (403).
 *   A valid internal bearer skips those two (non-browser callers), never the Host check.
 */
export function localGuard(opts: GuardOptions): MiddlewareHandler {
  return async (c, next) => {
    const port = opts.port();
    const host = (c.req.header("host") ?? "").toLowerCase();
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return problem(421, "misdirected request: unexpected Host");
    const method = c.req.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
      if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return problem(415, "content-type must be application/json");
    }
    if (!isInternal(c.req.raw, opts.internalToken)) {
      const origin = c.req.header("origin");
      if (origin !== undefined) {
        const allowed = [`http://127.0.0.1:${port}`, `http://localhost:${port}`, ...(opts.devOrigin ? [opts.devOrigin] : [])];
        if (!allowed.includes(origin)) return problem(403, "origin not allowed");
      }
      const site = c.req.header("sec-fetch-site");
      if (site === "cross-site" || site === "same-site") return problem(403, "cross-site requests are not allowed");
    }
    await next();
  };
}

/** 256 KB for every /v1 body; 4 MB for the internal pipeline's whole-report write. */
export function v1BodyLimit(internalToken: string | undefined): MiddlewareHandler {
  const onError = () => problem(413, "payload too large");
  const small = bodyLimit({ maxSize: DEFAULT_BODY_LIMIT, onError });
  const big = bodyLimit({ maxSize: VERSION_BODY_LIMIT, onError });
  return (c, next) => {
    const isVersionWrite = c.req.method === "POST" && /^\/v1\/reports\/[^/]+\/versions$/.test(c.req.path);
    return (isVersionWrite && isInternal(c.req.raw, internalToken) ? big : small)(c, next);
  };
}
