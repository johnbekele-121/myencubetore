import { createServer as createHttp, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer } from "../src/server.js";
import { SqliteRepo } from "../src/repo-sqlite.js";
import { fakeEngine } from "./fixtures.js";

const TOKEN = "fake-token-0000000000000000000000000000";
const HOST = "127.0.0.1:4500";
const SECRET = "sk-super-secret-key-1234567890";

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
      res.writeHead(req.url === "/v1/settings/providers" ? 201 : 200, { "content-type": "application/json" });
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

const provider = { id: "my-proxy", name: "My proxy", protocol: "openai", baseUrl: "https://example.com/v1", apiKey: SECRET };
const tiers = {
  fast: { providerId: "my-proxy", model: "m1", fallbacks: [] },
  standard: { providerId: "my-proxy", model: "m2", fallbacks: [] },
  deep: { providerId: "my-proxy", model: "m3", fallbacks: [] },
};
const limits = { maxConcurrency: 5, dailyTokenBudget: 0, maxRuns: 2 };
const search = { backend: "brave", apiKey: SECRET };

describe("settings proxy", () => {
  const cases: [string, string, string, unknown?][] = [
    ["POST", "/v1/settings/providers", "/v1/settings/providers", provider],
    ["PUT", "/v1/settings/providers/my-proxy", "/v1/settings/providers/my-proxy", provider],
    ["DELETE", "/v1/settings/providers/my-proxy", "/v1/settings/providers/my-proxy"],
    ["POST", "/v1/settings/providers/my-proxy/test", "/v1/settings/providers/my-proxy/test"],
    ["PUT", "/v1/settings/tiers", "/v1/settings/tiers", tiers],
    ["PUT", "/v1/settings/limits", "/v1/settings/limits", limits],
    ["PUT", "/v1/settings/search", "/v1/settings/search", search],
  ];
  for (const [method, path, expected, body] of cases) {
    it(`${method} ${path} forwards method, path, body and bearer`, async () => {
      const call = mk(await startPython());
      const res = await call(path, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
      expect(res.status).toBe(path === "/v1/settings/providers" ? 201 : 200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ method, path: expected, auth: `Bearer ${TOKEN}` });
      if (body) expect(JSON.parse(seen[0]!.body)).toEqual(body);
    });
  }

  it("GET /v1/settings passes the Python response through unchanged", async () => {
    const call = mk(await startPython());
    const res = await call("/v1/settings");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ echo: "/v1/settings", marker: "from-python" });
    expect(seen[0]).toMatchObject({ method: "GET", path: "/v1/settings", auth: `Bearer ${TOKEN}` });
  });

  it("passes Python error statuses and bodies through", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: "nope" }), { status: 422, headers: { "content-type": "application/json" } }));
    const call = mk("http://127.0.0.1:1", { fetch: fetchMock });
    const res = await call("/v1/settings/limits", { method: "PUT", body: JSON.stringify(limits) });
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: "nope" });
  });

  it("422 with messages for an invalid body, without forwarding", async () => {
    const call = mk(await startPython());
    const cases: [string, unknown][] = [
      ["/v1/settings/providers", { ...provider, protocol: "grpc" }],
      ["/v1/settings/providers", { ...provider, baseUrl: "http://evil.example.com" }],
      ["/v1/settings/providers", { ...provider, extra: 1 }],
      ["/v1/settings/tiers", { fast: tiers.fast }],
      ["/v1/settings/limits", { ...limits, maxRuns: 99 }],
      ["/v1/settings/search", { backend: "google" }],
    ];
    for (const [path, body] of cases) {
      const res = await call(path, { method: path === "/v1/settings/providers" ? "POST" : "PUT", body: JSON.stringify(body) });
      expect(res.status).toBe(422);
      const j = (await res.json()) as { error: string; messages: string[] };
      expect(j.error).toBe("invalid request");
      expect(j.messages.length).toBeGreaterThan(0);
      expect(j.messages.length).toBeLessThanOrEqual(10);
      for (const m of j.messages) expect(m.length).toBeLessThanOrEqual(300);
      expect(JSON.stringify(j)).not.toContain(SECRET);
      expect(JSON.stringify(j)).not.toContain("evil.example");
    }
    const bad = await call("/v1/settings/limits", { method: "PUT", body: "{" });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "invalid json" });
    expect(seen).toHaveLength(0);
  });

  it("422 for a bad provider id on every id route, without forwarding", async () => {
    const call = mk(await startPython());
    for (const [method, path] of [
      ["PUT", "/v1/settings/providers/BAD_ID"],
      ["DELETE", "/v1/settings/providers/x"],
      ["POST", "/v1/settings/providers/BAD_ID/test"],
    ] as const) {
      const res = await call(path, { method, ...(method === "PUT" ? { body: JSON.stringify(provider) } : {}) });
      expect(res.status).toBe(422);
      expect(await res.json()).toEqual({ error: "invalid request", messages: ["id: invalid provider id"] });
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect(seen).toHaveLength(0);
  });

  it("413 over 64 KB", async () => {
    const call = mk(await startPython());
    const res = await call("/v1/settings/providers", { method: "POST", body: JSON.stringify({ ...provider, name: "x".repeat(70 * 1024) }) });
    expect(res.status).toBe(413);
    expect(seen).toHaveLength(0);
  });

  it("503 agents unavailable when Python is down", async () => {
    const call = mk("http://127.0.0.1:1");
    for (const [method, path] of [["GET", "/v1/settings"], ["POST", "/v1/settings/providers/my-proxy/test"]] as const) {
      const res = await call(path, { method });
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "agents unavailable" });
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("504 on timeout (test route has its own, longer budget)", async () => {
    delayMs = 300;
    const call = mk(await startPython(), { settingsTimeoutMs: undefined });
    // default budgets are 10 s / 20 s; use a short-budget server for the timeout path
    const { settingsProxy } = await import("../src/settings-proxy.js");
    const { Hono } = await import("hono");
    const url = `http://127.0.0.1:${(python!.address() as AddressInfo).port}`;
    const app = new Hono().route("/", settingsProxy({ agentsUrl: url, internalToken: TOKEN, timeoutMs: 50, testTimeoutMs: 1000 }));
    const slow = await app.request("/v1/settings");
    expect(slow.status).toBe(504);
    expect(await slow.json()).toEqual({ error: "agents timeout" });
    expect(slow.headers.get("cache-control")).toBe("no-store");
    const test = await app.request("/v1/settings/providers/my-proxy/test", { method: "POST" });
    expect(test.status).toBe(200); // 300 ms < 1000 ms test budget
    void call;
  });

  it("default timeouts: 10 s ordinary, 25 s for the test route", async () => {
    const { SETTINGS_TIMEOUT_MS, SETTINGS_TEST_TIMEOUT_MS } = await import("../src/settings-proxy.js");
    expect(SETTINGS_TIMEOUT_MS).toBe(10_000);
    expect(SETTINGS_TEST_TIMEOUT_MS).toBe(25_000);
  });

  it("passes 409 and 503 bodies from Python through unchanged", async () => {
    for (const [status, body] of [[409, { error: "conflict", detail: "x" }], [503, { error: "vault locked" }]] as const) {
      const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "text/html" } }));
      const call = mk("http://127.0.0.1:1", { fetch: fetchMock });
      const res = await call("/v1/settings/providers/my-proxy", { method: "DELETE" });
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual(body);
      expect(res.headers.get("content-type")).toBe("application/json");
    }
  });

  it("always answers application/json, never the upstream content-type", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200, headers: { "content-type": "text/html" } }));
    const res = await mk("http://127.0.0.1:1", { fetch: fetchMock })("/v1/settings");
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("502 bad upstream response when the body exceeds 256 KB", async () => {
    const big = JSON.stringify({ pad: "x".repeat(300 * 1024) });
    const fetchMock = vi.fn(async () => new Response(big, { status: 200 }));
    const res = await mk("http://127.0.0.1:1", { fetch: fetchMock })("/v1/settings");
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "bad upstream response" });
    expect(res.headers.get("cache-control")).toBe("no-store");
    const ok = JSON.stringify({ pad: "x".repeat(200 * 1024) });
    const okRes = await mk("http://127.0.0.1:1", { fetch: vi.fn(async () => new Response(ok)) })("/v1/settings");
    expect(okRes.status).toBe(200);
  });

  it("never logs request bodies (apiKey)", async () => {
    const spies = (["log", "error", "warn", "info", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const call = mk(await startPython());
    await call("/v1/settings/providers", { method: "POST", body: JSON.stringify(provider) });
    await call("/v1/settings/providers", { method: "POST", body: JSON.stringify({ ...provider, protocol: "bad" }) });
    await call("/v1/settings/search", { method: "PUT", body: JSON.stringify(search) });
    const down = mk("http://127.0.0.1:1");
    await down("/v1/settings/providers", { method: "POST", body: JSON.stringify(provider) });
    const out = spies.flatMap((s) => s.mock.calls).map((a) => JSON.stringify(a)).join("\n");
    expect(out).not.toContain(SECRET);
  });

  it("the guard runs first: cross-site Origin 403, bad content-type 415, bad Host 421", async () => {
    const call = mk(await startPython());
    expect((await call("/v1/settings", { headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect((await call("/v1/settings/limits", { method: "PUT", headers: { origin: "https://evil.example" }, body: JSON.stringify(limits) })).status).toBe(403);
    expect((await call("/v1/settings/limits", { method: "PUT", headers: { "content-type": "text/plain" }, body: JSON.stringify(limits) })).status).toBe(415);
    expect((await call("/v1/settings", { headers: { host: "evil.example" } })).status).toBe(421);
    expect(seen).toHaveLength(0);
    expect((await call("/v1/settings", { headers: { origin: `http://127.0.0.1:4500` } })).status).toBe(200);
  });
});
