import { createServer as createHttp, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer } from "../src/server.js";
import { SqliteRepo } from "../src/repo-sqlite.js";
import { READY_BRIEF, READY_RAW, READY_SCENARIO, seedReadyIdea } from "./ready-idea.js";
import { fakeEngine } from "./fixtures.js";

const TOKEN = "fake-token-0000000000000000000000000000";
const TS = "2026-12-22T00:00:00.000Z";
const HOST = { host: "127.0.0.1:4500" };
const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const ev = (seq: number, type = "text.delta", extra: Record<string, unknown> = {}) =>
  type === "text.delta" ? { runId: "run-1", seq, ts: TS, type, agentId: "market", text: `t${seq}`, ...extra } : { runId: "run-1", seq, ts: TS, type, ...extra };
const doneEv = (seq: number) => ev(seq, "run.done", { tokensIn: 1, tokensOut: 2, costUsd: 0 });
const post = (app: { request: (p: string, i?: RequestInit) => Response | Promise<Response> }, events: unknown[], headers: Record<string, string> = auth) =>
  app.request("/internal/events", { method: "POST", headers, body: JSON.stringify({ events }) });

async function readSse(res: Response): Promise<{ id: string; event: string }[]> {
  const text = await res.text();
  return text
    .split("\n\n")
    .map((b) => ({ id: /^id: (.*)$/m.exec(b)?.[1], event: /^event: (.*)$/m.exec(b)?.[1] }))
    .filter((m): m is { id: string; event: string } => m.id !== undefined && m.event !== undefined);
}

let repo: SqliteRepo;
let python: Server | undefined;
const servers: { close: () => void }[] = [];
afterEach(() => {
  for (const r of servers.splice(0)) r.close();
  repo.close();
  python?.close();
  python = undefined;
});
beforeEach(() => {
  repo = new SqliteRepo(":memory:");
});

/** Hono's app.request sends no Host header; add the loopback Host (and a JSON content-type for bodies) like a real client. */
const withHost = <A extends { request: (p: string, i?: RequestInit) => Response | Promise<Response> }>(app: A): A => {
  const request = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (!headers.has("host")) headers.set("host", HOST.host);
    if (init.method && init.method !== "GET" && !headers.has("content-type")) headers.set("content-type", "application/json");
    return app.request(path, { ...init, headers });
  };
  return { ...app, request } as A;
};

const mk = (extra: Parameters<typeof createServer>[0] extends infer T ? Partial<T> : never = {}) =>
  mkRaw(extra, true);
const mkRaw = (extra: Parameters<typeof createServer>[0] extends infer T ? Partial<T> : never, wrap: boolean) => {
  const s = createServer({ repo, engine: fakeEngine, internalToken: TOKEN, agentsUrl: "http://127.0.0.1:1", webDist: "/nonexistent-dir-xyz", heartbeatMs: 20, port: 4500, ...extra });
  servers.push(s.relay);
  return wrap ? { ...s, app: withHost(s.app) } : s;
};

describe("POST /internal/events", () => {
  it("401 without or with a wrong token", async () => {
    const { app } = mk();
    expect((await post(app, [ev(0)], { "content-type": "application/json" })).status).toBe(401);
    expect((await post(app, [ev(0)], { authorization: "Bearer fake-token-1111111111111111111111111111", "content-type": "application/json" })).status).toBe(401);
  });

  it("401 when the server has no token configured", async () => {
    const { app } = mk({ internalToken: undefined });
    expect((await post(app, [ev(0)])).status).toBe(401);
  });

  it("stores events and returns the count", async () => {
    const { app } = mk();
    const res = await post(app, [ev(0), ev(1)]);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ stored: 2 });
    expect(repo.eventsSince("run-1", -1)).toHaveLength(2);
  });

  it("400 on a bad shape, 422 with the first invalid index", async () => {
    const { app } = mk();
    const bad = await app.request("/internal/events", { method: "POST", headers: auth, body: JSON.stringify({ nope: 1 }) });
    expect(bad.status).toBe(400);
    expect((await app.request("/internal/events", { method: "POST", headers: auth, body: "{" })).status).toBe(400);
    const res = await post(app, [ev(0), ev(1, "text.delta", { text: 5 })]);
    expect(res.status).toBe(422);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    expect(await res.json()).toMatchObject({ index: 1 });
    expect(repo.eventsSince("run-1", -1)).toHaveLength(0);
  });

  it("413 over 2 MB", async () => {
    const { app } = mk();
    const res = await app.request("/internal/events", { method: "POST", headers: auth, body: JSON.stringify({ events: [ev(0, "text.delta", { text: "x".repeat(2_200_000) })] }) });
    expect(res.status).toBe(413);
  });

  it("updates the runs table on run.done", async () => {
    const { app } = mk();
    await post(app, [ev(0, "run.started", { mode: "agent", agents: ["market"] }), doneEv(1)]);
    expect(repo.getRun("run-1")?.state).toBe("done");
  });
});

describe("GET /v1/runs/:runId/events", () => {
  it("streams id/event/data and closes after run.done", async () => {
    const { app } = mk();
    await post(app, [ev(0, "run.started", { mode: "agent", agents: ["market"] }), ev(1), doneEv(2)]);
    const res = await app.request("/v1/runs/run-1/events");
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(await readSse(res)).toEqual([
      { id: "0", event: "run.started" },
      { id: "1", event: "text.delta" },
      { id: "2", event: "run.done" },
    ]);
  });

  it("honours Last-Event-ID and ?after=", async () => {
    const { app } = mk();
    await post(app, [ev(0), ev(1), ev(2), doneEv(3)]);
    expect((await readSse(await app.request("/v1/runs/run-1/events", { headers: { "last-event-id": "1" } }))).map((e) => e.id)).toEqual(["2", "3"]);
    expect((await readSse(await app.request("/v1/runs/run-1/events?after=2"))).map((e) => e.id)).toEqual(["3"]);
    expect((await app.request("/v1/runs/run-1/events?after=abc")).status).toBe(400);
  });

  it("goes live after replay and sends heartbeats", async () => {
    const { app } = mk();
    await post(app, [ev(0)]);
    const res = await app.request("/v1/runs/run-1/events");
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let text = "";
    const until = async (re: RegExp) => {
      while (!re.test(text)) {
        const { done, value } = await reader.read();
        if (done) break;
        text += dec.decode(value);
      }
    };
    await until(/id: 0/);
    await until(/: hb/);
    await post(app, [ev(1), doneEv(2)]);
    await until(/event: run.done/);
    expect(text).toMatch(/id: 1[\s\S]*id: 2/);
    expect((await reader.read()).done).toBe(true);
  });

  it("relay.close() ends open streams (graceful shutdown)", async () => {
    const { app, relay } = mk();
    await post(app, [ev(0)]);
    const res = await app.request("/v1/runs/run-1/events");
    const reader = res.body!.getReader();
    await reader.read().then(() => {}, () => {}).catch(() => {}); // may be heartbeat
    relay.close();
    let done = false;
    for (let i = 0; i < 20 && !done; i++) done = (await reader.read()).done;
    expect(done).toBe(true);
  });
});

describe("run proxy", () => {
  const startPython = async (handler: (req: { method?: string; url?: string; auth?: string; body: string }) => { status: number; body: unknown }) => {
    python = createHttp((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const r = handler({ ...(req.method ? { method: req.method } : {}), ...(req.url ? { url: req.url } : {}), ...(req.headers.authorization ? { auth: req.headers.authorization } : {}), body });
        res.writeHead(r.status, { "content-type": "application/json" }).end(JSON.stringify(r.body));
      });
    });
    await new Promise<void>((r) => python!.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(python!.address() as AddressInfo).port}`;
  };
  const startBody = { ideaId: "shiftplate" };
  beforeEach(() => seedReadyIdea(repo, "shiftplate"));

  it("forwards POST /v1/runs with the bearer token and records the run", async () => {
    const seen: { auth?: string; url?: string; body: string }[] = [];
    const agentsUrl = await startPython((r) => (seen.push(r), { status: 202, body: { runId: "run-9", ideaId: "shiftplate" } }));
    const { app } = mk({ agentsUrl });
    const res = await app.request("/v1/runs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(startBody) });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ runId: "run-9", ideaId: "shiftplate" });
    expect(seen[0]).toMatchObject({ auth: `Bearer ${TOKEN}`, url: "/v1/runs" });
    expect(JSON.parse(seen[0]!.body)).toEqual({ ideaId: "shiftplate", raw: READY_RAW, scenario: READY_SCENARIO, brief: READY_BRIEF });
    expect(repo.getRun("run-9")).toMatchObject({ ideaId: "shiftplate", state: "queued" });
  });

  it("422 on a body that is not a RunCreateRequest (Python not called)", async () => {
    let called = false;
    const agentsUrl = await startPython(() => ((called = true), { status: 200, body: {} }));
    const { app } = mk({ agentsUrl });
    const res = await app.request("/v1/runs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ideaId: "shiftplate", raw: "client text" }) });
    expect(res.status).toBe(422);
    expect(called).toBe(false);
  });

  it("503 agents_unavailable when Python is down", async () => {
    const { app } = mk(); // agentsUrl points at a closed port
    const start = await app.request("/v1/runs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(startBody) });
    expect(start.status).toBe(503);
    expect(await start.json()).toEqual({ error: "agents_unavailable" });
    expect((await app.request("/v1/runs/run-1")).status).toBe(503);
    expect((await app.request("/v1/runs/run-1/cancel", { method: "POST" })).status).toBe(503);
  });

  it("GET falls back to the runs table when Python does not know the run, else 404", async () => {
    const agentsUrl = await startPython(() => ({ status: 404, body: { error: "unknown run" } }));
    const { app } = mk({ agentsUrl });
    expect((await app.request("/v1/runs/run-1")).status).toBe(404);
    await post(app, [ev(0, "run.started", { mode: "agent", agents: [] }), doneEv(1)]);
    const res = await app.request("/v1/runs/run-1");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ runId: "run-1", state: "done", tokensIn: 1 });
  });

  it("forwards cancel with the bearer token", async () => {
    const seen: string[] = [];
    const agentsUrl = await startPython((r) => (seen.push(`${r.method} ${r.url} ${r.auth}`), { status: 200, body: { ok: true } }));
    const { app } = mk({ agentsUrl });
    expect((await app.request("/v1/runs/run-1/cancel", { method: "POST" })).status).toBe(200);
    expect(seen).toEqual([`POST /v1/runs/run-1/cancel Bearer ${TOKEN}`]);
  });
});

describe("chat, api and static", () => {
  it("serves chat health", async () => {
    const res = await mk().app.request("/v1/chat/health");
    expect(await res.json()).toEqual({ ok: true });
  });

  it("mounts the api for the rest of /v1", async () => {
    const { app } = mk();
    const res = await app.request("/v1/ideas");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  it("shows a text page when the web app is not built", async () => {
    const res = await mk().app.request("/");
    expect(res.status).toBe(200);
    expect(await res.text()).toMatch(/not built yet/);
  });

  it("serves the web build with an SPA fallback, but not for /v1", async () => {
    const dist = mkdtempSync(join(tmpdir(), "mye-web-"));
    writeFileSync(join(dist, "index.html"), "<html>spa</html>");
    writeFileSync(join(dist, "app.js"), "console.log(1)");
    const { app } = mk({ webDist: dist });
    expect(await (await app.request("/")).text()).toContain("spa");
    expect(await (await app.request("/ideas/some-route")).text()).toContain("spa");
    expect(await (await app.request("/app.js")).text()).toContain("console.log");
    expect((await app.request("/v1/nothing-here")).status).toBe(404);
  });
});
