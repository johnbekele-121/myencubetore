import { createServer as createHttp, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createServer } from "../src/server.js";
import { SqliteRepo } from "../src/repo-sqlite.js";
import { profileProxy, PROFILE_ANSWER_TIMEOUT_MS, PROFILE_TIMEOUT_MS } from "../src/profile-proxy.js";
import { fakeEngine } from "./fixtures.js";

const TOKEN = "fake-token-0000000000000000000000000000";
const HOST = "127.0.0.1:4500";

interface Seen {
  method: string;
  path: string;
  auth: string | undefined;
  body: string;
}
let repo: SqliteRepo;
let python: Server | undefined;
let seen: Seen[];
let delayMs = 0;
const closers: { close: () => void }[] = [];

beforeEach(() => {
  repo = new SqliteRepo(":memory:");
  seen = [];
  delayMs = 0;
});
afterEach(() => {
  for (const c of closers.splice(0)) c.close();
  repo.close();
  python?.closeAllConnections();
  python?.close();
  python = undefined;
  vi.restoreAllMocks();
});

const readBody = (req: IncomingMessage) =>
  new Promise<string>((res) => {
    let b = "";
    req.on("data", (d) => (b += d));
    req.on("end", () => res(b));
  });

async function startPython(): Promise<string> {
  python = createHttp(async (req, res) => {
    const body = await readBody(req);
    seen.push({ method: req.method ?? "", path: req.url ?? "", auth: req.headers.authorization, body });
    const reply = () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ echo: req.url, marker: "from-python" }));
    };
    if (delayMs) setTimeout(reply, delayMs);
    else reply();
  });
  await new Promise<void>((r) => python!.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(python.address() as AddressInfo).port}`;
}

function mk(agentsUrl: string, extra: Record<string, unknown> = {}) {
  const s = createServer({ repo, engine: fakeEngine, internalToken: TOKEN, agentsUrl, webDist: "/nonexistent-dir-xyz", port: 4500, ...extra });
  closers.push(s.relay);
  return (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (!headers.has("host")) headers.set("host", HOST);
    if (init.method && init.method !== "GET" && !headers.has("content-type")) headers.set("content-type", "application/json");
    return Promise.resolve(s.app.request(path, { ...init, headers }));
  };
}

const upstream = (status: number, body: unknown) =>
  vi.fn(async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

describe("profile proxy", () => {
  const cases: [string, string, string, string?][] = [
    ["POST", "/v1/profile/import", "/v1/profile/import", JSON.stringify({ text: "I build web apps.", source: "paste" })],
    ["POST", "/v1/profile/facts/merge", "/v1/profile/facts/merge", JSON.stringify({ ids: ["f_aa", "f_bb"], text: "merged" })],
    ["GET", "/v1/profile/facts?status=pending", "/v1/profile/facts?status=pending"],
    ["POST", "/v1/profile/facts/f_0a1b/confirm", "/v1/profile/facts/f_0a1b/confirm"],
    ["DELETE", "/v1/profile/facts/f_0a1b", "/v1/profile/facts/f_0a1b"],
    ["GET", "/v1/profile/documents", "/v1/profile/documents"],
    ["GET", "/v1/profile/documents/d_0a1b2c3d", "/v1/profile/documents/d_0a1b2c3d"],
    ["POST", "/v1/profile/documents/d_0a1b2c3d/retry", "/v1/profile/documents/d_0a1b2c3d/retry"],
    ["DELETE", "/v1/profile/documents/d_0a1b2c3d", "/v1/profile/documents/d_0a1b2c3d"],
    ["GET", "/v1/profile/graph", "/v1/profile/graph"],
    ["GET", "/v1/profile/coverage?ideaId=example&market=PL&funding=angel", "/v1/profile/coverage?ideaId=example&market=PL&funding=angel"],
    ["GET", "/v1/profile/agent-context?ideaId=example", "/v1/profile/agent-context?ideaId=example"],
    ["GET", "/v1/profile/questions?status=open", "/v1/profile/questions?status=open"],
    ["POST", "/v1/profile/questions/q_0a1b2c3d/answer", "/v1/profile/questions/q_0a1b2c3d/answer", JSON.stringify({ selected: ["o1"] })],
    ["POST", "/v1/profile/questions/q_0a1b2c3d/dismiss", "/v1/profile/questions/q_0a1b2c3d/dismiss"],
  ];
  for (const [method, path, expected, body] of cases) {
    it(`${method} ${path} forwards method, path, body and bearer`, async () => {
      const call = mk(await startPython());
      const res = await call(path, { method, ...(body ? { body } : {}) });
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toEqual({ echo: expected, marker: "from-python" });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ method, path: expected, auth: `Bearer ${TOKEN}` });
      if (body) expect(seen[0]!.body).toBe(body);
    });
  }

  it("rejects a foreign Host before forwarding (guard)", async () => {
    const call = mk(await startPython());
    const res = await call("/v1/profile/graph", { headers: { host: "evil.example.com" } });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(seen).toHaveLength(0);
  });

  it("422 for a malformed fact id, without forwarding", async () => {
    const call = mk(await startPython());
    for (const [method, path] of [["POST", "/v1/profile/facts/BAD-ID/confirm"], ["DELETE", "/v1/profile/facts/x"]] as const) {
      const res = await call(path, { method });
      expect(res.status).toBe(422);
      expect((await res.json()) as { error: { code: string } }).toMatchObject({ error: { code: "invalid_request" } });
    }
    expect(seen).toHaveLength(0);
  });

  it("422 for a malformed document id, without forwarding", async () => {
    const call = mk(await startPython());
    for (const [method, path] of [
      ["GET", "/v1/profile/documents/BAD"],
      ["GET", "/v1/profile/documents/d_xyz"],
      ["GET", "/v1/profile/documents/d_0a1b"],
      ["POST", "/v1/profile/documents/f_0a1b2c3d/retry"],
      ["DELETE", "/v1/profile/documents/D_0A1B2C3D"],
    ] as const) {
      const res = await call(path, { method });
      expect(res.status).toBe(422);
      expect((await res.json()) as { error: { code: string } }).toMatchObject({ error: { code: "invalid_request" } });
    }
    expect(seen).toHaveLength(0);
  });

  it("passes 202 and 200 through for import and retry", async () => {
    const doc = { document: { id: "d_0a1b2c3d" }, reused: false };
    const f = upstream(202, doc);
    const call = mk("http://127.0.0.1:1", { fetch: f });
    const imp = await call("/v1/profile/import", { method: "POST", body: JSON.stringify({ text: "hi", source: "paste" }) });
    expect(imp.status).toBe(202);
    expect(await imp.json()).toEqual(doc);
    const retry = await call("/v1/profile/documents/d_0a1b2c3d/retry", { method: "POST" });
    expect(retry.status).toBe(202);
    const reused = await mk("http://127.0.0.1:1", { fetch: upstream(200, { ...doc, reused: true }) })("/v1/profile/import", { method: "POST", body: "{}" });
    expect(reused.status).toBe(200);
    expect(((await reused.json()) as { reused: boolean }).reused).toBe(true);
  });

  it("maps document error codes to fixed messages", async () => {
    const secret = "profile-text-that-must-not-leak";
    for (const [status, code, msg] of [
      [409, "too_many_documents", "Too many imported documents"],
      [409, "too_many_pending", "pending facts"],
      [409, "not_retryable", "only failed"],
      [409, "document_busy", "still being processed"],
      [404, "not_found", "not found"],
    ] as const) {
      const call = mk("http://127.0.0.1:1", { fetch: upstream(status, { error: { code, message: secret } }) });
      const res = await call("/v1/profile/documents/d_0a1b2c3d", { method: "DELETE" });
      expect(res.status).toBe(status);
      const text = await res.text();
      expect(text).not.toContain(secret);
      const body = JSON.parse(text) as { error: { code: string; message: string } };
      expect(body.error.code).toBe(code);
      expect(body.error.message).toContain(msg);
    }
  });

  it("maps upstream errors to a fixed code and message, never echoing upstream text", async () => {
    const secret = "profile-text-that-must-not-leak";
    for (const [status, code] of [
      [409, "too_many_pending"],
      [422, "merge_refused"],
      [502, "extraction_failed"],
      [503, "no_provider"],
      [429, "budget"],
    ] as const) {
      const call = mk("http://127.0.0.1:1", { fetch: upstream(status, { error: { code, message: secret } }) });
      const res = await call("/v1/profile/facts", { method: "GET" });
      expect(res.status).toBe(status);
      const text = await res.text();
      expect(text).not.toContain(secret);
      expect(JSON.parse(text)).toMatchObject({ error: { code } });
    }
    const odd = mk("http://127.0.0.1:1", { fetch: upstream(500, `<html>${secret}</html>`) });
    const r = await odd("/v1/profile/graph");
    expect(r.status).toBe(500);
    const t = await r.text();
    expect(t).not.toContain(secret);
    expect(JSON.parse(t)).toMatchObject({ error: { code: "internal" } });
    const weird = mk("http://127.0.0.1:1", { fetch: upstream(422, { error: { code: "Bad Code!", message: secret } }) });
    expect(JSON.parse(await (await weird("/v1/profile/graph")).text())).toMatchObject({ error: { code: "internal" } });
  });

  it("502 upstream_unavailable when Python is down", async () => {
    const call = mk("http://127.0.0.1:1");
    const res = await call("/v1/profile/graph");
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: { code: "upstream_unavailable" } });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("502 when the upstream body is too large (declared or streamed)", async () => {
    const big = "x".repeat(2 * 1024 * 1024 + 10);
    const declared = vi.fn(async () => new Response(big, { status: 200, headers: { "content-length": String(big.length) } }));
    expect((await mk("http://127.0.0.1:1", { fetch: declared })("/v1/profile/graph")).status).toBe(502);
    const streamed = vi.fn(async () => new Response(big, { status: 200 }));
    const res = await mk("http://127.0.0.1:1", { fetch: streamed })("/v1/profile/graph");
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: { code: "upstream_invalid" } });
  });

  it("413 over 256 KB on import and over 16 KB on merge, without forwarding", async () => {
    const call = mk(await startPython());
    const big = await call("/v1/profile/import", { method: "POST", body: JSON.stringify({ text: "x".repeat(270 * 1024) }) });
    expect(big.status).toBe(413);
    const merge = await call("/v1/profile/facts/merge", { method: "POST", body: JSON.stringify({ ids: ["a", "b"], text: "x".repeat(20 * 1024) }) });
    expect(merge.status).toBe(413);
    expect(seen).toHaveLength(0);
  });

  it("accepts a 200 KB import body", async () => {
    const call = mk(await startPython());
    const res = await call("/v1/profile/import", { method: "POST", body: JSON.stringify({ text: "a".repeat(200 * 1024) }) });
    expect(res.status).toBe(200);
    expect(seen[0]!.body.length).toBeGreaterThan(200 * 1024);
  });

  it("drops an oversized query string", async () => {
    const call = mk(await startPython());
    await call(`/v1/profile/facts?status=${"a".repeat(600)}`);
    expect(seen[0]!.path).toBe("/v1/profile/facts");
  });

  it("504 on timeout, import included", async () => {
    delayMs = 300;
    const url = await startPython();
    const app = new Hono().route("/", profileProxy({ agentsUrl: url, internalToken: TOKEN, timeoutMs: 50 }));
    const slow = await app.request("/v1/profile/graph");
    expect(slow.status).toBe(504);
    expect(await slow.json()).toMatchObject({ error: { code: "upstream_timeout" } });
    const imp = await app.request("/v1/profile/import", { method: "POST", body: JSON.stringify({ text: "hi" }), headers: { "content-type": "application/json" } });
    expect(imp.status).toBe(504);
  });

  it("default timeout is 15 s, import included", () => {
    expect(PROFILE_TIMEOUT_MS).toBe(15_000);
  });

  it("answer default timeout is 60 s, above the 45 s upstream model cap", () => {
    expect(PROFILE_ANSWER_TIMEOUT_MS).toBe(60_000);
  });

  it("422 for a malformed question id on answer and dismiss, without forwarding", async () => {
    const call = mk(await startPython());
    for (const [method, path, body] of [
      ["POST", "/v1/profile/questions/BAD/answer", JSON.stringify({ selected: ["o1"] })],
      ["POST", "/v1/profile/questions/f_0a1b2c3d/answer", JSON.stringify({ selected: ["o1"] })],
      ["POST", "/v1/profile/questions/q_xyz/answer", JSON.stringify({ selected: ["o1"] })],
      ["POST", "/v1/profile/questions/q_0a1b/dismiss", undefined],
      ["POST", "/v1/profile/questions/Q_0A1B2C3D/dismiss", undefined],
    ] as const) {
      const res = await call(path, { method, ...(body !== undefined ? { body } : {}) });
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ error: { code: "invalid_request" } });
    }
    expect(seen).toHaveLength(0);
  });

  it("answer forwards a free-text body and passes the 200 result through", async () => {
    const body = JSON.stringify({ text: "I led the team for two years" });
    const result = { question: { id: "q_0a1b2c3d", status: "resolved" }, facts: [], removed: [] };
    const f = upstream(200, result);
    const call = mk("http://127.0.0.1:1", { fetch: f });
    const res = await call("/v1/profile/questions/q_0a1b2c3d/answer", { method: "POST", body });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual(result);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:1/v1/profile/questions/q_0a1b2c3d/answer");
    expect(init.method).toBe("POST");
    expect(init.body).toBe(body);
  });

  it("answer maps 409 and 422 to their status and code, never echoing upstream text", async () => {
    const secret = "profile-text-that-must-not-leak";
    for (const [status, code] of [
      [409, "not_open"],
      [422, "invalid_request"],
    ] as const) {
      const call = mk("http://127.0.0.1:1", { fetch: upstream(status, { error: { code, message: secret } }) });
      const res = await call("/v1/profile/questions/q_0a1b2c3d/answer", { method: "POST", body: JSON.stringify({ selected: ["o1"] }) });
      expect(res.status).toBe(status);
      const text = await res.text();
      expect(text).not.toContain(secret);
      expect(JSON.parse(text)).toMatchObject({ error: { code } });
    }
  });

  it("question error codes map to their status, code and fixed message, never echoing upstream text", async () => {
    const secret = "profile-text-that-must-not-leak";
    const answer = { method: "POST", body: JSON.stringify({ selected: ["o1"] }) };
    for (const [path, init, status, code, msg] of [
      ["/v1/profile/questions/q_0a1b2c3d/answer", answer, 409, "not_open", "already answered or skipped"],
      ["/v1/profile/questions/q_0a1b2c3d/answer", answer, 422, "nothing_to_store", "never stored"],
      ["/v1/profile/questions/q_0a1b2c3d/answer", answer, 502, "clarify_failed", "nothing was changed"],
      ["/v1/profile/facts/f_0a1b2c3d/confirm", { method: "POST" }, 409, "question_open", "answer or skip the open question"],
    ] as const) {
      const call = mk("http://127.0.0.1:1", { fetch: upstream(status, { error: { code, message: secret } }) });
      const res = await call(path, init);
      expect(res.status).toBe(status);
      const text = await res.text();
      expect(text).not.toContain(secret);
      const body = JSON.parse(text) as { error: { code: string; message: string } };
      expect(body.error.code).toBe(code);
      expect(body.error.message).toContain(msg);
    }
  });

  it("dismiss passes 200 and 404 through with no body upstream", async () => {
    const f = upstream(200, { question: { id: "q_0a1b2c3d", status: "dismissed" }, facts: [], removed: [] });
    const ok = await mk("http://127.0.0.1:1", { fetch: f })("/v1/profile/questions/q_0a1b2c3d/dismiss", { method: "POST" });
    expect(ok.status).toBe(200);
    const [, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.body).toBeUndefined();
    const missing = await mk("http://127.0.0.1:1", { fetch: upstream(404, { error: { code: "not_found", message: "x" } }) })(
      "/v1/profile/questions/q_0a1b2c3d/dismiss",
      { method: "POST" },
    );
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: "not_found" } });
  });

  it("413 for an oversized answer body, without forwarding", async () => {
    const call = mk(await startPython());
    const res = await call("/v1/profile/questions/q_0a1b2c3d/answer", { method: "POST", body: JSON.stringify({ text: "x".repeat(20 * 1024) }) });
    expect(res.status).toBe(413);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(seen).toHaveLength(0);
  });

  it("504 on timeout for the question routes", async () => {
    delayMs = 300;
    const url = await startPython();
    const app = new Hono().route("/", profileProxy({ agentsUrl: url, internalToken: TOKEN, timeoutMs: 50, answerTimeoutMs: 50 }));
    const list = await app.request("/v1/profile/questions");
    expect(list.status).toBe(504);
    expect(await list.json()).toMatchObject({ error: { code: "upstream_timeout" } });
    const answer = await app.request("/v1/profile/questions/q_0a1b2c3d/answer", {
      method: "POST",
      body: JSON.stringify({ selected: ["o1"] }),
      headers: { "content-type": "application/json" },
    });
    expect(answer.status).toBe(504);
    const dismiss = await app.request("/v1/profile/questions/q_0a1b2c3d/dismiss", { method: "POST" });
    expect(dismiss.status).toBe(504);
  });

  it("answers get the longer timeout; other question routes keep the short one", async () => {
    delayMs = 150;
    const url = await startPython();
    const app = new Hono().route("/", profileProxy({ agentsUrl: url, internalToken: TOKEN, timeoutMs: 50, answerTimeoutMs: 1000 }));
    const answer = await app.request("/v1/profile/questions/q_0a1b2c3d/answer", {
      method: "POST",
      body: JSON.stringify({ text: "I led the team for two years" }),
      headers: { "content-type": "application/json" },
    });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({ marker: "from-python" });
    const dismiss = await app.request("/v1/profile/questions/q_0a1b2c3d/dismiss", { method: "POST" });
    expect(dismiss.status).toBe(504);
    expect(await dismiss.json()).toMatchObject({ error: { code: "upstream_timeout" } });
  });

  it("a small answer timeout still gives 504 upstream_timeout for answers", async () => {
    delayMs = 300;
    const url = await startPython();
    const app = new Hono().route("/", profileProxy({ agentsUrl: url, internalToken: TOKEN, timeoutMs: 50, answerTimeoutMs: 50 }));
    const res = await app.request("/v1/profile/questions/q_0a1b2c3d/answer", {
      method: "POST",
      body: JSON.stringify({ selected: ["o1"] }),
      headers: { "content-type": "application/json" },
    });
    expect(res.status).toBe(504);
    expect(await res.json()).toMatchObject({ error: { code: "upstream_timeout" } });
  });

  it("sends no authorization header without an internal token", async () => {
    const url = await startPython();
    const app = new Hono().route("/", profileProxy({ agentsUrl: url, internalToken: undefined }));
    await app.request("/v1/profile/graph");
    expect(seen[0]!.auth).toBeUndefined();
  });
});
