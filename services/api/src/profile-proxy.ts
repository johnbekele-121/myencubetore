import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { problem } from "./relay/routes.js";

/** Import bodies are up to 50,000 characters (JSON-escaped, possibly multi-byte). */
export const PROFILE_IMPORT_BODY_LIMIT = 256 * 1024;
export const PROFILE_BODY_LIMIT = 16 * 1024;
export const PROFILE_TIMEOUT_MS = 15_000;
/** Answers can call a model upstream, which is capped at 45 s. */
export const PROFILE_ANSWER_TIMEOUT_MS = 60_000;
export const PROFILE_UPSTREAM_MAX_BYTES = 2 * 1024 * 1024;
const FACT_ID = /^[a-z0-9_]{2,48}$/;
const DOCUMENT_ID = /^d_[a-f0-9]{8,32}$/;
const QUESTION_ID = /^q_[a-f0-9]{8,32}$/;
const CODE = /^[a-z_]{2,32}$/;
const MAX_QUERY = 512;

/** Fixed texts per upstream error code: upstream message text is never echoed. */
const MESSAGES: Record<string, string> = {
  too_large: "the import is too large",
  invalid_request: "the request was not accepted",
  too_many_pending: "review or remove pending facts before importing more",
  too_many_documents: "Too many imported documents. Wait for the queue to finish or delete old documents first.",
  not_retryable: "only failed documents can be retried",
  document_busy: "the document is still being processed",
  extraction_failed: "no usable facts were extracted; nothing was stored",
  no_provider: "no model provider is available",
  budget: "daily token budget reached",
  merge_refused: "these facts cannot be merged with that text",
  not_open: "this question was already answered or skipped",
  nothing_to_store: "the answer only contained details that are never stored",
  clarify_failed: "the answer could not be applied; nothing was changed",
  question_open: "answer or skip the open question about this fact first",
  not_found: "not found",
  unknown_idea: "unknown idea",
  engine_unavailable: "the engine is unavailable",
  internal: "request failed",
};

export interface ProfileProxyDeps {
  /** Base URL of the Python agents server. */
  agentsUrl: string;
  internalToken: string | undefined;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Timeout for POST .../answer (a typed answer may call a model upstream). Defaults to PROFILE_ANSWER_TIMEOUT_MS. */
  answerTimeoutMs?: number;
}

const noStore = (r: Response): Response => {
  r.headers.set("cache-control", "no-store");
  return r;
};
const json = (status: number, body: unknown): Response =>
  noStore(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
const fail = (status: number, code: string): Response => json(status, { error: { code, message: MESSAGES[code] ?? "request failed" } });

/** Reads the upstream body up to the cap; undefined when it is larger. */
async function readCapped(r: Response): Promise<string | undefined> {
  const declared = Number(r.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > PROFILE_UPSTREAM_MAX_BYTES) {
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
    if (total > PROFILE_UPSTREAM_MAX_BYTES) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Error bodies keep only a well-formed code; the message comes from the fixed table above. */
function mapError(status: number, text: string): Response {
  let code = "internal";
  try {
    const c = (JSON.parse(text) as { error?: { code?: unknown } }).error?.code;
    if (typeof c === "string" && CODE.test(c)) code = c;
  } catch {
    /* non-JSON upstream error */
  }
  return fail(status >= 400 && status < 600 ? status : 502, code);
}

/** Proxies the Python profile API (/v1/profile/*) through the single Node origin. Bodies (profile text) are never logged. */
export function profileProxy(deps: ProfileProxyDeps) {
  const app = new Hono();
  const doFetch = deps.fetch ?? fetch;
  const base = deps.agentsUrl.replace(/\/$/, "");
  const timeout = deps.timeoutMs ?? PROFILE_TIMEOUT_MS;
  const answerTimeout = deps.answerTimeoutMs ?? PROFILE_ANSWER_TIMEOUT_MS;
  const onError = () => noStore(problem(413, "payload too large"));
  const importLimit = bodyLimit({ maxSize: PROFILE_IMPORT_BODY_LIMIT, onError });
  const smallLimit = bodyLimit({ maxSize: PROFILE_BODY_LIMIT, onError });

  const forward = async (method: string, path: string, query: string, body: string | undefined, timeoutMs: number): Promise<Response> => {
    const headers = new Headers();
    if (deps.internalToken) headers.set("authorization", `Bearer ${deps.internalToken}`);
    if (body !== undefined) headers.set("content-type", "application/json");
    try {
      const r = await doFetch(`${base}${path}${query}`, { method, headers, ...(body !== undefined ? { body } : {}), signal: AbortSignal.timeout(timeoutMs) });
      const text = await readCapped(r);
      if (text === undefined) return fail(502, "upstream_invalid");
      if (!r.ok) return mapError(r.status, text);
      return noStore(new Response(text, { status: r.status, headers: { "content-type": "application/json" } }));
    } catch (e) {
      if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) return fail(504, "upstream_timeout");
      return fail(502, "upstream_unavailable");
    }
  };

  const query = (c: Context): string => {
    const q = new URL(c.req.url).search;
    return q.length > MAX_QUERY ? "" : q;
  };
  const factId = (c: Context): string | Response => {
    const id = c.req.param("id") ?? "";
    return FACT_ID.test(id) ? id : fail(422, "invalid_request");
  };
  const documentId = (c: Context): string | Response => {
    const id = c.req.param("id") ?? "";
    return DOCUMENT_ID.test(id) ? id : fail(422, "invalid_request");
  };
  const questionId = (c: Context): string | Response => {
    const id = c.req.param("id") ?? "";
    return QUESTION_ID.test(id) ? id : fail(422, "invalid_request");
  };
  const bodyText = async (c: Context): Promise<string> => c.req.text();

  app.post("/v1/profile/import", importLimit, async (c) => forward("POST", "/v1/profile/import", "", await bodyText(c), timeout));
  app.post("/v1/profile/facts/merge", smallLimit, async (c) => forward("POST", "/v1/profile/facts/merge", "", await bodyText(c), timeout));
  app.get("/v1/profile/facts", (c) => forward("GET", "/v1/profile/facts", query(c), undefined, timeout));
  app.post("/v1/profile/facts/:id/confirm", (c) => {
    const id = factId(c);
    return typeof id === "string" ? forward("POST", `/v1/profile/facts/${id}/confirm`, "", undefined, timeout) : id;
  });
  app.delete("/v1/profile/facts/:id", (c) => {
    const id = factId(c);
    return typeof id === "string" ? forward("DELETE", `/v1/profile/facts/${id}`, "", undefined, timeout) : id;
  });
  app.get("/v1/profile/documents", () => forward("GET", "/v1/profile/documents", "", undefined, timeout));
  app.get("/v1/profile/documents/:id", (c) => {
    const id = documentId(c);
    return typeof id === "string" ? forward("GET", `/v1/profile/documents/${id}`, "", undefined, timeout) : id;
  });
  app.post("/v1/profile/documents/:id/retry", (c) => {
    const id = documentId(c);
    return typeof id === "string" ? forward("POST", `/v1/profile/documents/${id}/retry`, "", undefined, timeout) : id;
  });
  app.delete("/v1/profile/documents/:id", (c) => {
    const id = documentId(c);
    return typeof id === "string" ? forward("DELETE", `/v1/profile/documents/${id}`, "", undefined, timeout) : id;
  });
  app.get("/v1/profile/questions", (c) => forward("GET", "/v1/profile/questions", query(c), undefined, timeout));
  app.post("/v1/profile/questions/:id/answer", smallLimit, async (c) => {
    const id = questionId(c);
    return typeof id === "string" ? forward("POST", `/v1/profile/questions/${id}/answer`, "", await bodyText(c), answerTimeout) : id;
  });
  app.post("/v1/profile/questions/:id/dismiss", (c) => {
    const id = questionId(c);
    return typeof id === "string" ? forward("POST", `/v1/profile/questions/${id}/dismiss`, "", undefined, timeout) : id;
  });
  app.get("/v1/profile/graph", () => forward("GET", "/v1/profile/graph", "", undefined, timeout));
  app.get("/v1/profile/coverage", (c) => forward("GET", "/v1/profile/coverage", query(c), undefined, timeout));
  app.get("/v1/profile/agent-context", (c) => forward("GET", "/v1/profile/agent-context", query(c), undefined, timeout));

  return app;
}
