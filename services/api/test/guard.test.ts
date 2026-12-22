import { mkdtempSync, writeFileSync, statSync, chmodSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer } from "../src/server.js";
import { SqliteRepo } from "../src/repo-sqlite.js";
import { agentsUrlFromEnv, dbPathFromEnv, hardenDbFiles } from "../src/config.js";
import { fakeEngine } from "./fixtures.js";

const TOKEN = "fake-token-0000000000000000000000000000";
const TS = "2026-12-22T00:00:00.000Z";
const H = { host: "127.0.0.1:4500", "content-type": "application/json" };

let repo: SqliteRepo;
const closers: { close: () => void }[] = [];
beforeEach(() => {
  repo = new SqliteRepo(":memory:");
});
afterEach(() => {
  for (const c of closers.splice(0)) c.close();
  repo.close();
});
const mk = (extra: Partial<Parameters<typeof createServer>[0]> = {}) => {
  const s = createServer({ repo, engine: fakeEngine, internalToken: TOKEN, agentsUrl: "http://127.0.0.1:1", webDist: "/nonexistent-dir-xyz", heartbeatMs: 20, port: 4500, ...extra });
  closers.push(s.relay);
  return s.app;
};
const ev = (runId: string, seq: number, type = "text.delta", extra: Record<string, unknown> = {}) =>
  type === "text.delta" ? { runId, seq, ts: TS, type, agentId: "market", text: "t", ...extra } : { runId, seq, ts: TS, type, ...extra };
const done = (runId: string, seq: number) => ev(runId, seq, "run.done", { tokensIn: 1, tokensOut: 2, costUsd: 0 });
const ingest = (app: ReturnType<typeof mk>, events: unknown[]) =>
  app.request("/internal/events", { method: "POST", headers: { ...H, authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ events }) });
const idea = JSON.stringify({ raw: "Hospital canteen surplus for night-shift staff" });

describe("local guard", () => {
  it("421 for a foreign or missing Host, even with the internal bearer", async () => {
    const app = mk();
    expect((await app.request("/v1/ideas", { headers: { host: "evil.com" } })).status).toBe(421);
    expect((await app.request("/v1/ideas", { headers: { host: "127.0.0.1:9999" } })).status).toBe(421);
    expect((await app.request("/v1/ideas", { headers: { host: "evil.com", authorization: `Bearer ${TOKEN}` } })).status).toBe(421);
    expect((await app.request("/v1/ideas", { headers: { host: "localhost:4500" } })).status).toBe(200);
    expect((await app.request("/v1/ideas", { headers: { host: "127.0.0.1:4500" } })).status).toBe(200);
  });

  it("415 for a non-JSON POST (text/plain simple request)", async () => {
    const app = mk();
    const res = await app.request("/v1/ideas", { method: "POST", headers: { host: H.host, "content-type": "text/plain" }, body: idea });
    expect(res.status).toBe(415);
    expect((await app.request("/v1/ideas", { method: "POST", headers: { host: H.host }, body: idea })).status).toBe(415);
    expect((await app.request("/v1/ideas", { method: "POST", headers: H, body: idea })).status).toBe(201);
  });

  it("403 for a foreign Origin; own origins and the dev origin pass", async () => {
    const app = mk({ devOrigin: "http://localhost:5173" });
    const get = (origin: string) => app.request("/v1/ideas", { headers: { host: H.host, origin } });
    expect((await get("https://evil.com")).status).toBe(403);
    expect((await get("http://127.0.0.1:4501")).status).toBe(403);
    expect((await get("http://127.0.0.1:4500")).status).toBe(200);
    expect((await get("http://localhost:4500")).status).toBe(200);
    expect((await get("http://localhost:5173")).status).toBe(200);
    expect((await get("https://evil.com")).headers.get("access-control-allow-origin")).toBeNull();
  });

  it("403 for Sec-Fetch-Site cross-site / same-site; same-origin passes", async () => {
    const app = mk();
    const get = (site: string) => app.request("/v1/ideas", { headers: { host: H.host, "sec-fetch-site": site } });
    expect((await get("cross-site")).status).toBe(403);
    expect((await get("same-site")).status).toBe(403);
    expect((await get("same-origin")).status).toBe(200);
    expect((await get("none")).status).toBe(200);
  });

  it("a valid internal bearer skips Origin and Sec-Fetch checks", async () => {
    const app = mk();
    const res = await app.request("/v1/ideas", { headers: { host: H.host, origin: "https://evil.com", "sec-fetch-site": "cross-site", authorization: `bearer  ${TOKEN} ` } });
    expect(res.status).toBe(200);
    const bad = await app.request("/v1/ideas", { headers: { host: H.host, origin: "https://evil.com", authorization: "Bearer wrong-wrong-wrong-wrong-wrong-wrong" } });
    expect(bad.status).toBe(403);
  });
});

describe("body limits", () => {
  it("413 over 256 KB on /v1, 4 MB for internal version writes", async () => {
    const app = mk();
    const big = JSON.stringify({ raw: "x".repeat(300_000) });
    expect((await app.request("/v1/ideas", { method: "POST", headers: H, body: big })).status).toBe(413);
    await app.request("/v1/ideas", { method: "POST", headers: H, body: JSON.stringify({ id: "shiftplate", raw: "Hospital canteen surplus for night-shift staff" }) });
    const huge = JSON.stringify({ pad: "x".repeat(300_000) });
    const internal = { ...H, authorization: `Bearer ${TOKEN}` };
    // within the 4 MB limit: reaches validation (400), not the limiter (413)
    expect((await app.request("/v1/reports/shiftplate/versions", { method: "POST", headers: internal, body: huge })).status).toBe(400);
    expect((await app.request("/v1/reports/shiftplate/versions", { method: "POST", headers: H, body: huge })).status).toBe(413);
    expect((await app.request("/v1/reports/shiftplate/versions", { method: "POST", headers: internal, body: JSON.stringify({ pad: "x".repeat(4_200_000) }) })).status).toBe(413);
  });
});

describe("SSE limits", () => {
  it("404 for a run with no row and no events", async () => {
    const app = mk();
    expect((await app.request("/v1/runs/nope/events", { headers: { host: H.host } })).status).toBe(404);
  });

  it("429 beyond the subscriber cap, and the slot frees when the client goes away", async () => {
    const app = mk({ maxSubscribers: 1 });
    await ingest(app, [ev("run-1", 0)]);
    const ctl = new AbortController();
    const first = await app.request("/v1/runs/run-1/events", { headers: { host: H.host }, signal: ctl.signal });
    expect(first.status).toBe(200);
    const reader = first.body!.getReader();
    await reader.read();
    expect((await app.request("/v1/runs/run-1/events", { headers: { host: H.host } })).status).toBe(429);
    await reader.cancel();
    await new Promise((r) => setTimeout(r, 50));
    const again = await app.request("/v1/runs/run-1/events", { headers: { host: H.host } });
    expect(again.status).toBe(200);
    await again.body!.cancel();
  });

  it("closes streams after the max lifetime", async () => {
    const app = mk({ maxStreamMs: 80 });
    await ingest(app, [ev("run-1", 0)]);
    const res = await app.request("/v1/runs/run-1/events", { headers: { host: H.host } });
    const reader = res.body!.getReader();
    let finished = false;
    for (let i = 0; i < 50 && !finished; i++) finished = (await reader.read()).done;
    expect(finished).toBe(true);
  });
});

describe("relay limits", () => {
  it("409 for new events on a finished run; duplicates are ignored", async () => {
    const app = mk();
    expect((await ingest(app, [ev("run-1", 0), done("run-1", 1)])).status).toBe(200);
    const dup = await ingest(app, [done("run-1", 1)]);
    expect(dup.status).toBe(200);
    expect(await dup.json()).toEqual({ stored: 0 });
    expect((await ingest(app, [ev("run-1", 2)])).status).toBe(409);
    expect(repo.eventsSince("run-1", -1)).toHaveLength(2);
  });

  it("413 when a run exceeds the event cap, storing nothing from the failing batch", async () => {
    const app = mk({ maxEventsPerRun: 3 });
    expect((await ingest(app, [ev("run-1", 0), ev("run-1", 1)])).status).toBe(200);
    expect((await ingest(app, [ev("run-1", 2), ev("run-1", 3)])).status).toBe(413);
    expect(repo.eventsSince("run-1", -1)).toHaveLength(2);
  });

  it("a run row created by the relay gets its idea id from the proxy reply", async () => {
    const seen = { ideaId: "" };
    const fetchFn = (async () => new Response(JSON.stringify({ runId: "run-1" }), { status: 202, headers: { "content-type": "application/json" } })) as typeof fetch;
    const app = mk({ fetch: fetchFn });
    await ingest(app, [ev("run-1", 0, "run.started", { mode: "agent", agents: [] })]);
    expect(repo.getRun("run-1")?.ideaId).toBe("unknown");
    const body = { ideaId: "shiftplate", raw: "Hospital canteens sell surplus meals.", scenario: { market: "US", funding: "bootstrapped" } };
    expect((await app.request("/v1/runs", { method: "POST", headers: H, body: JSON.stringify(body) })).status).toBe(202);
    seen.ideaId = repo.getRun("run-1")!.ideaId;
    expect(seen.ideaId).toBe("shiftplate");
  });

  it("putRun replaces an unknown idea id but never a known one", () => {
    const base = { id: "r", userId: "local", state: "queued", status: {}, createdAt: TS, updatedAt: TS };
    repo.putRun({ ...base, ideaId: "unknown" });
    repo.putRun({ ...base, ideaId: "a-idea" });
    expect(repo.getRun("r")?.ideaId).toBe("a-idea");
    repo.putRun({ ...base, ideaId: "b-idea" });
    expect(repo.getRun("r")?.ideaId).toBe("a-idea");
  });
});

describe("data files", () => {
  it("creates the db directory 0700 and tightens loose file modes", () => {
    const root = mkdtempSync(join(tmpdir(), "mye-perm-"));
    const old = process.env.MYE_DB_PATH;
    process.env.MYE_DB_PATH = join(root, "data", "mye.db");
    try {
      dbPathFromEnv();
      expect(statSync(join(root, "data")).mode & 0o777).toBe(0o700);
      mkdirSync(join(root, "data"), { recursive: true });
      for (const f of ["mye.db", "mye.db-wal", "mye.db-shm"]) {
        writeFileSync(join(root, "data", f), "x");
        chmodSync(join(root, "data", f), 0o644);
      }
      hardenDbFiles(process.env.MYE_DB_PATH);
      for (const f of ["mye.db", "mye.db-wal", "mye.db-shm"]) expect(statSync(join(root, "data", f)).mode & 0o777).toBe(0o600);
    } finally {
      if (old === undefined) delete process.env.MYE_DB_PATH;
      else process.env.MYE_DB_PATH = old;
    }
  });
});

describe("MYE_AGENTS_URL", () => {
  const prev = process.env.MYE_AGENTS_URL;
  afterEach(() => {
    if (prev === undefined) delete process.env.MYE_AGENTS_URL;
    else process.env.MYE_AGENTS_URL = prev;
  });
  it("defaults to loopback and accepts loopback http hosts", () => {
    delete process.env.MYE_AGENTS_URL;
    expect(agentsUrlFromEnv()).toBe("http://127.0.0.1:4600");
    for (const u of ["http://127.0.0.1:4601", "http://localhost:4600", "http://[::1]:4600"]) {
      process.env.MYE_AGENTS_URL = u;
      expect(agentsUrlFromEnv()).toBe(u);
    }
  });
  it("refuses non-http, non-loopback, credentialed or malformed values", () => {
    for (const u of ["https://127.0.0.1:4600", "http://example.com:4600", "http://10.0.0.5:4600", "http://user:pw@127.0.0.1:4600", "not a url", "http://127.0.0.1.evil.test"]) {
      process.env.MYE_AGENTS_URL = u;
      expect(() => agentsUrlFromEnv(), u).toThrow(/MYE_AGENTS_URL/);
    }
  });
});
