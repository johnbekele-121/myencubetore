import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Report, ReportDiff } from "@mye/contracts";
import { createServer } from "../src/server.js";
import { SqliteRepo } from "../src/repo-sqlite.js";
import { diffReports } from "../src/diff.js";
import { fakeEngine, report1 } from "./fixtures.js";

const TOKEN = "fake-token-0000000000000000000000000000";
const TS = "2026-12-22T00:00:00.000Z";
const HOST = { host: "127.0.0.1:4500" };
const OTHER = { ...HOST, authorization: `Bearer ${TOKEN}`, "x-mye-user": "someone-else" };

let repo: SqliteRepo;
const closers: { close: () => void }[] = [];
beforeEach(() => {
  repo = new SqliteRepo(":memory:");
});
afterEach(() => {
  for (const c of closers.splice(0)) c.close();
  repo.close();
});

function mk(fetchFn?: typeof fetch, extra: Record<string, unknown> = {}) {
  const s = createServer({ repo, engine: fakeEngine, internalToken: TOKEN, agentsUrl: "http://agents.test", webDist: "/nonexistent-dir-xyz", port: 4500, ...(fetchFn ? { fetch: fetchFn } : {}), ...extra });
  closers.push(s.relay);
  return s.app;
}
const get = (app: ReturnType<typeof mk>, path: string, headers: Record<string, string> = HOST) => Promise.resolve(app.request(path, { headers }));

async function seedIdea() {
  await repo.createIdea({ id: "shiftplate", userId: "local", raw: "idea text here", stage: "dd", currentVersion: 0, createdAt: TS });
}
async function seedVersions() {
  await seedIdea();
  const v1: Report = structuredClone(report1);
  await repo.appendVersion("local", "shiftplate", { report: v1, summary: { version: 1, author: "system:pipeline", reason: "init", overall: 6.1, createdAt: TS } });
  const v2: Report = structuredClone(report1);
  v2.version = 2;
  v2.thesis = "A new thesis.";
  v2.dimensions[0]!.score = 7.5;
  v2.findings.push({ id: "finding:compliance:0", persona: "compliance", text: "A finding", grounding: { kind: "estimate", method: "test" } } as Report["findings"][number]);
  v2.assumptions[0] = { ...v2.assumptions[0]!, status: "pass" } as Report["assumptions"][number];
  v2.assumptions.push({ id: "A5", text: "Another", status: "open" } as Report["assumptions"][number]);
  v2.sources.push({ id: 6, title: "New source", publisher: "P", kind: "statute", url: "https://example.com/x" } as Report["sources"][number]);
  await repo.appendVersion("local", "shiftplate", { report: v2, summary: { version: 2, author: "persona:compliance", reason: "r", overall: 6.9, createdAt: TS } });
}

describe("GET /v1/runs?ideaId=", () => {
  const run = (id: string, ideaId: string, createdAt: string, userId = "local", status: Record<string, unknown> = {}) =>
    repo.putRun({ id, ideaId, userId, state: "done", status, createdAt, updatedAt: createdAt });

  it("lists runs newest first as RunStatus", async () => {
    await seedIdea();
    run("r1", "shiftplate", "2026-12-22T00:00:01.000Z");
    run("r2", "shiftplate", "2026-12-22T00:00:02.000Z", "local", { version: 2 });
    run("r3", "other-idea", "2026-12-22T00:00:03.000Z");
    const res = await get(mk(), "/v1/runs?ideaId=shiftplate");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([
      { runId: "r2", ideaId: "shiftplate", state: "done", startedAt: "2026-12-22T00:00:02.000Z", version: 2 },
      { runId: "r1", ideaId: "shiftplate", state: "done", startedAt: "2026-12-22T00:00:01.000Z" },
    ]);
  });

  it("caps at 50", async () => {
    await seedIdea();
    for (let i = 0; i < 55; i++) run(`r${i}`, "shiftplate", new Date(Date.parse(TS) + i * 1000).toISOString());
    const body = (await (await get(mk(), "/v1/runs?ideaId=shiftplate")).json()) as { runId: string }[];
    expect(body).toHaveLength(50);
    expect(body[0]!.runId).toBe("r54");
  });

  it("422 when ideaId is missing or invalid", async () => {
    for (const q of ["", "?ideaId=", "?ideaId=A_B", "?ideaId=ab"]) {
      const res = await get(mk(), `/v1/runs${q}`);
      expect(res.status).toBe(422);
      const b = (await res.json()) as { error: string; messages: string[] };
      expect(b.error).toBe("invalid request");
      expect(b.messages.length).toBeGreaterThan(0);
    }
  });

  it("404 for an unknown idea and for another user's idea", async () => {
    await repo.createIdea({ id: "theirs", userId: "someone-else", raw: "idea text here", stage: "dd", currentVersion: 0, createdAt: TS });
    run("rx", "theirs", TS, "someone-else");
    expect((await get(mk(), "/v1/runs?ideaId=missing-idea")).status).toBe(404);
    expect((await get(mk(), "/v1/runs?ideaId=theirs")).status).toBe(404);
  });
});

describe("GET /v1/reports/:ideaId/diff", () => {
  it("diffs two versions", async () => {
    await seedVersions();
    const res = await get(mk(), "/v1/reports/shiftplate/diff?from=1&to=2");
    expect(res.status).toBe(200);
    const d = (await res.json()) as ReportDiff;
    expect(d.ideaId).toBe("shiftplate");
    expect([d.from, d.to]).toEqual([1, 2]);
    expect(d.overall).toEqual({ before: 6.1, after: 6.9 });
    expect(d.scores).toEqual([{ key: "competition", label: "Competition", before: 6.5, after: 7.5 }]);
    expect(d.findingsAdded.map((f) => f.id)).toEqual(["finding:compliance:0"]);
    expect(d.findingsRemoved).toEqual([]);
    expect(d.assumptionsAdded.map((a) => a.id)).toEqual(["A5"]);
    expect(d.assumptionsChanged).toHaveLength(1);
    expect(d.assumptionsChanged[0]!.before.status).toBe("open");
    expect(d.assumptionsChanged[0]!.after.status).toBe("pass");
    expect(d.sourcesAdded.map((s) => s.id)).toEqual([6]);
    expect(d.thesisChanged).toBe(true);
  });

  it("reverse diff shows removals", async () => {
    await seedVersions();
    const d = (await (await get(mk(), "/v1/reports/shiftplate/diff?from=2&to=1")).json()) as ReportDiff;
    expect(d.findingsRemoved.map((f) => f.id)).toEqual(["finding:compliance:0"]);
    expect(d.assumptionsRemoved.map((a) => a.id)).toEqual(["A5"]);
    expect(d.sourcesAdded).toEqual([]);
    expect(d.overall).toEqual({ before: 6.9, after: 6.1 });
  });

  it("validates from/to and existence", async () => {
    await seedVersions();
    const app = mk();
    for (const q of ["", "?from=1", "?from=1&to=x", "?from=0&to=1", "?from=-1&to=2", "?from=1.5&to=2", "?from=2&to=2"]) {
      const res = await get(app, `/v1/reports/shiftplate/diff${q}`);
      expect(res.status, q).toBe(422);
    }
    expect((await get(app, "/v1/reports/shiftplate/diff?from=1&to=9")).status).toBe(404);
    expect((await get(app, "/v1/reports/shiftplate/diff?from=9&to=1")).status).toBe(404);
    expect((await get(app, "/v1/reports/nope-idea/diff?from=1&to=2")).status).toBe(404);
  });

  it("404 for another user's idea", async () => {
    await seedVersions();
    expect((await get(mk(), "/v1/reports/shiftplate/diff?from=1&to=2", OTHER)).status).toBe(404);
  });

  it("handles dimensions that appear or vanish, and identical reports", () => {
    const a = structuredClone(report1);
    const b = structuredClone(report1);
    b.dimensions = [{ key: "new", label: "New", weight: 1, score: 3, owner: "intel" } as Report["dimensions"][number]];
    const d = diffReports({ report: a, overall: 1 }, { report: b, overall: 2 });
    expect(d.scores).toContainEqual({ key: "new", label: "New", before: null, after: 3 });
    expect(d.scores).toContainEqual({ key: "competition", label: "Competition", before: 6.5, after: null });
    const same = diffReports({ report: a, overall: 1 }, { report: structuredClone(a), overall: 1 });
    expect(same.scores).toEqual([]);
    expect(same.thesisChanged).toBe(false);
  });
});

describe("GET /v1/personas", () => {
  const cards = [{ id: "intel", name: "Intel", initials: "IN", color: "#fff", wave: 1, tier: "standard", owns: [], reads: [], mandate: "m" }];
  const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("proxies with the bearer token and caches the success", async () => {
    let calls = 0;
    let auth: string | null = null;
    const f = (async (url: string, init: RequestInit) => {
      calls++;
      expect(url).toBe("http://agents.test/v1/personas");
      auth = new Headers(init.headers).get("authorization");
      return jsonRes(cards);
    }) as unknown as typeof fetch;
    const app = mk(f);
    const r1 = await get(app, "/v1/personas");
    expect(r1.status).toBe(200);
    expect(r1.headers.get("cache-control")).toBe("max-age=300");
    expect(await r1.json()).toEqual(cards);
    const r2 = await get(app, "/v1/personas");
    expect(await r2.json()).toEqual(cards);
    expect(calls).toBe(1);
    expect(auth).toBe(`Bearer ${TOKEN}`);
  });

  it("maps upstream failures and does not cache them", async () => {
    let mode = "down";
    const f = (async () => {
      if (mode === "down") throw new TypeError("fetch failed");
      if (mode === "timeout") throw Object.assign(new Error("t"), { name: "TimeoutError" });
      if (mode === "500") return jsonRes({ x: 1 }, 500);
      if (mode === "obj") return jsonRes({ not: "array" });
      if (mode === "bad") return new Response("nope{", { status: 200 });
      if (mode === "big") return new Response("[" + '"x",'.repeat(80_000) + '"y"]', { status: 200 });
      if (mode === "bigheader") return new Response("[]", { status: 200, headers: { "content-length": "999999" } });
      return jsonRes(cards);
    }) as unknown as typeof fetch;
    const app = mk(f);
    const expectStatus = async (m: string, s: number) => {
      mode = m;
      const res = await get(app, "/v1/personas");
      expect(res.status, m).toBe(s);
      expect(res.headers.get("cache-control")).toBe("no-store");
    };
    await expectStatus("down", 503);
    await expectStatus("timeout", 504);
    await expectStatus("500", 502);
    await expectStatus("obj", 502);
    await expectStatus("bad", 502);
    await expectStatus("big", 502);
    await expectStatus("bigheader", 502);
    mode = "ok";
    expect((await get(app, "/v1/personas")).status).toBe(200);
  });
});

describe("SPA serving", () => {
  it("serves the default dist when present but never swallows /v1 or /internal", async () => {
    const dist = mkdtempSync(join(tmpdir(), "mye-web-"));
    writeFileSync(join(dist, "index.html"), "<html>spa</html>");
    const app = mk(undefined, { webDist: dist });
    expect(await (await get(app, "/some/route")).text()).toContain("spa");
    for (const p of ["/v1/unknown", "/internal/unknown"]) {
      const res = await get(app, p);
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toContain("problem+json");
    }
  });

  it("adds security headers to web app responses (CSP allows wasm), not to /v1", async () => {
    const dist = mkdtempSync(join(tmpdir(), "mye-web-"));
    writeFileSync(join(dist, "index.html"), "<html>spa</html>");
    writeFileSync(join(dist, "engine.wasm"), Buffer.from([0, 97, 115, 109]));
    const app = mk(undefined, { webDist: dist });
    for (const p of ["/", "/ideas/x/report", "/engine.wasm"]) {
      const res = await get(app, p);
      expect(res.status).toBe(200);
      const csp = res.headers.get("content-security-policy") ?? "";
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("'wasm-unsafe-eval'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    }
    expect((await get(app, "/engine.wasm")).headers.get("content-type")).toContain("application/wasm");
    expect((await get(app, "/v1/unknown")).headers.get("content-security-policy")).toBeNull();
  });

  it("the default web dist resolves to <repo>/apps/web/dist", async () => {
    const { webDistFromEnv, REPO_ROOT } = await import("../src/config.js");
    delete process.env.MYE_WEB_DIST;
    expect(webDistFromEnv()).toBe(join(REPO_ROOT, "apps/web/dist"));
  });
});
