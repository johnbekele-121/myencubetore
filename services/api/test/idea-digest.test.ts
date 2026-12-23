import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IdeaDigest } from "@mye/contracts";
import { createApp } from "../src/app.js";
import { MIGRATIONS, migrate } from "../src/db/migrations.js";
import { httpIdeaDigester, IdeaDigestError, type IdeaDigester } from "../src/idea-digest.js";
import { buildReportPdf } from "../src/pdf/report-pdf.js";
import { InMemoryRepo } from "../src/repo.js";
import { SqliteRepo } from "../src/repo-sqlite.js";
import { fakeEngine } from "./fixtures.js";
import { input } from "./pdf-fixtures.js";
import { extract } from "./pdf-text.js";

const TOKEN = "fake-token-0000000000000000000000000000";
const H = { authorization: `Bearer ${TOKEN}`, "x-mye-user": "u1", "content-type": "application/json" };
const RAW = "a markeplace for used bycicle parts, local shops only";
const GOOD: IdeaDigest = { title: "Used bicycle parts marketplace", summary: "An online marketplace where local shops sell used bicycle parts to nearby riders." };

const digester = (fn: (raw: string) => Promise<IdeaDigest>): IdeaDigester & { calls: string[] } => {
  const calls: string[] = [];
  return { calls, digest: (raw) => (calls.push(raw), fn(raw)) };
};
const make = (d?: IdeaDigester) => createApp({ repo: new InMemoryRepo(), engine: fakeEngine, internalToken: TOKEN, newId: () => "bikeparts", ...(d ? { digester: d } : {}) });
const send = (app: ReturnType<typeof make>, method: string, path: string, body?: unknown) =>
  app.request(`/v1${path}`, { method, headers: H, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });

afterEach(() => vi.restoreAllMocks());

describe("POST /v1/ideas with a digester", () => {
  it("stores and returns the title and summary", async () => {
    const d = digester(async () => GOOD);
    const app = make(d);
    const res = await send(app, "POST", "/ideas", { raw: RAW });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ id: "bikeparts", raw: RAW, ...GOOD });
    expect(d.calls).toEqual([RAW]);
    expect(await (await send(app, "GET", "/ideas/bikeparts")).json()).toMatchObject(GOOD);
  });

  it.each([
    ["throws", async () => { throw new Error(`boom ${RAW}`); }],
    ["times out", async () => { throw new IdeaDigestError(504, "digest timed out"); }],
    ["returns an invalid body", async () => ({ title: "x" }) as unknown as IdeaDigest],
  ])("still creates the idea without them when the digester %s", async (_n, fn) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // an invalid body from a custom digester is stored only if it passes; the http digester rejects it (see below)
    const app = make(digester(fn));
    const res = await send(app, "POST", "/ideas", { raw: RAW });
    expect(res.status).toBe(201);
    const idea = (await res.json()) as Record<string, unknown>;
    expect(idea.raw).toBe(RAW);
    if (_n !== "returns an invalid body") {
      expect("title" in idea).toBe(false);
      expect("summary" in idea).toBe(false);
      expect(warn).toHaveBeenCalled();
      expect(JSON.stringify(warn.mock.calls)).not.toContain("markeplace");
    }
  });

  it("still creates the idea when no digester is configured", async () => {
    const res = await send(make(), "POST", "/ideas", { raw: RAW });
    expect(res.status).toBe(201);
    expect(Object.keys((await res.json()) as object)).not.toContain("title");
  });
});

describe("PATCH /v1/ideas/:id", () => {
  const seeded = async () => {
    const app = make(digester(async () => GOOD));
    await send(app, "POST", "/ideas", { raw: RAW });
    return app;
  };
  it("updates the given fields and returns the idea", async () => {
    const app = await seeded();
    const res = await send(app, "PATCH", "/ideas/bikeparts", { title: "Bike parts exchange" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ title: "Bike parts exchange", summary: GOOD.summary, raw: RAW });
    const res2 = await send(app, "PATCH", "/ideas/bikeparts", { summary: "A short but valid summary sentence." });
    expect(await res2.json()).toMatchObject({ title: "Bike parts exchange", summary: "A short but valid summary sentence." });
  });
  it("rejects bad bodies", async () => {
    const app = await seeded();
    expect((await send(app, "PATCH", "/ideas/bikeparts", { title: "x".repeat(81) })).status).toBe(422);
    expect((await send(app, "PATCH", "/ideas/bikeparts", { title: "Fine title", stage: "plan" })).status).toBe(422);
    expect((await send(app, "PATCH", "/ideas/bikeparts", {})).status).toBe(422);
    expect((await send(app, "PATCH", "/ideas/bikeparts", { title: 5 })).status).toBe(422);
    expect((await send(app, "PATCH", "/ideas/bikeparts", "not json")).status).toBe(400);
    expect((await send(app, "PATCH", "/ideas/bikeparts", [1])).status).toBe(400);
  });
  it("404s for an unknown idea", async () => {
    expect((await send(await seeded(), "PATCH", "/ideas/nope-nope", { title: "Fine title" })).status).toBe(404);
  });
});

describe("POST /v1/ideas/:id/digest", () => {
  it("regenerates from the stored raw text", async () => {
    let n = 0;
    const d = digester(async () => (n++ === 0 ? { title: "First title", summary: "First summary sentence here." } : GOOD));
    const app = make(d);
    await send(app, "POST", "/ideas", { raw: RAW });
    const res = await send(app, "POST", "/ideas/bikeparts/digest");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: "bikeparts", raw: RAW, ...GOOD });
    expect(d.calls).toEqual([RAW, RAW]);
    expect(await (await send(app, "GET", "/ideas/bikeparts")).json()).toMatchObject(GOOD);
  });
  it.each([[429, 429], [502, 502], [503, 503], [504, 504]] as const)("maps a digester %i error to %i with a generic message", async (up, out) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const app = make(digester(async () => { throw new IdeaDigestError(up, `secret ${RAW}`); }));
    await send(app, "POST", "/ideas", { raw: RAW });
    const res = await send(app, "POST", "/ideas/bikeparts/digest");
    expect(res.status).toBe(out);
    expect(JSON.stringify(await res.json())).not.toContain("markeplace");
  });
  it("answers 502 for an unexpected error, 404 for an unknown idea, 501 without a digester", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const app = make(digester(async () => { throw new Error("x"); }));
    await send(app, "POST", "/ideas", { raw: RAW });
    expect((await send(app, "POST", "/ideas/bikeparts/digest")).status).toBe(502);
    expect((await send(app, "POST", "/ideas/nope-nope/digest")).status).toBe(404);
    const bare = make();
    await send(bare, "POST", "/ideas", { raw: RAW });
    expect((await send(bare, "POST", "/ideas/bikeparts/digest")).status).toBe(501);
  });
});

describe("httpIdeaDigester", () => {
  const make2 = (f: typeof fetch, timeoutMs?: number) => httpIdeaDigester({ agentsUrl: "http://127.0.0.1:4600/", internalToken: TOKEN, fetch: f, ...(timeoutMs ? { timeoutMs } : {}) });
  const reply = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

  it("posts {raw} with the bearer token and validates the body", async () => {
    const seen: { url: string; auth: string | null; body: unknown }[] = [];
    const d = make2((async (url: string, init: RequestInit) => {
      seen.push({ url, auth: new Headers(init.headers).get("authorization"), body: JSON.parse(init.body as string) });
      return new Response(JSON.stringify(GOOD), { status: 200 });
    }) as unknown as typeof fetch);
    expect(await d.digest(RAW)).toEqual(GOOD);
    expect(seen).toEqual([{ url: "http://127.0.0.1:4600/internal/ideas/digest", auth: `Bearer ${TOKEN}`, body: { raw: RAW } }]);
  });
  it("maps failures", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const [status, expected] of [[429, 429], [503, 503], [504, 504], [413, 502], [422, 502], [502, 502]] as const) {
      const err = await make2(reply(status, { error: RAW })).digest(RAW).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(IdeaDigestError);
      expect((err as IdeaDigestError).status).toBe(expected);
      expect((err as IdeaDigestError).message).not.toContain("markeplace");
    }
    expect(await make2(reply(200, { title: "ok", summary: "short" })).digest(RAW).catch((e: unknown) => e)).toMatchObject({ status: 502 });
    expect(await make2(reply(200, { ...GOOD, extra: 1 })).digest(RAW).catch((e: unknown) => e)).toMatchObject({ status: 502 });
    expect(await make2((async () => new Response("<html>", { status: 200 })) as unknown as typeof fetch).digest(RAW).catch((e: unknown) => e)).toMatchObject({ status: 502 });
    expect(await make2((async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch).digest(RAW).catch((e: unknown) => e)).toMatchObject({ status: 502 });
  });
  it("times out as 504", async () => {
    const hang = ((_u: string, init: RequestInit) => new Promise((_r, rej) => init.signal!.addEventListener("abort", () => rej(init.signal!.reason)))) as unknown as typeof fetch;
    expect(await make2(hang, 20).digest(RAW).catch((e: unknown) => e)).toMatchObject({ status: 504 });
  });
  it("through the app, an invalid body still creates the idea without a title", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const app = make(make2(reply(200, { title: "ok" })));
    const res = await send(app, "POST", "/ideas", { raw: RAW });
    expect(res.status).toBe(201);
    expect(Object.keys((await res.json()) as object)).not.toContain("title");
  });
});

describe("migration 6", () => {
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
  it("keeps ideas created before the digest readable, without title or summary keys", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mye-digest-"));
    dirs.push(dir);
    const path = join(dir, "db.sqlite");
    const old = new Database(path);
    migrate(old, MIGRATIONS.slice(0, 5));
    old.prepare("INSERT INTO ideas (user_id, id, raw, stage, current_version, created_at) VALUES (?, ?, ?, ?, ?, ?)").run("u1", "old-idea", "an older idea", "dd", 0, "2026-12-01T00:00:00.000Z");
    old.close();

    const repo = new SqliteRepo(path);
    const idea = await repo.getIdea("u1", "old-idea");
    expect(idea).toEqual({ id: "old-idea", userId: "u1", raw: "an older idea", stage: "dd", currentVersion: 0, createdAt: "2026-12-01T00:00:00.000Z" });
    expect(await repo.listIdeas("u1")).toEqual([idea]);
    expect(await repo.updateIdea("u1", "old-idea", { title: "Older idea" })).toMatchObject({ title: "Older idea" });
    expect(await repo.updateIdea("u1", "missing", { title: "Nope" })).toBeNull();
    await repo.createIdea({ id: "new-idea", userId: "u1", raw: "a newer idea", stage: "dd", currentVersion: 0, createdAt: "2026-12-02T00:00:00.000Z", ...GOOD });
    expect(await repo.getIdea("u1", "new-idea")).toMatchObject(GOOD);
  });
});

describe("report PDF with a digested idea", { timeout: 30_000 }, () => {
  it("uses the title, then the summary and an As submitted line with the raw text", async () => {
    const t = await extract(await buildReportPdf({ ...input, title: GOOD.title, summary: GOOD.summary }));
    const p1 = t.pages[0]!.replace(/\s+/g, " ");
    expect(p1).toContain(GOOD.title);
    expect(p1.indexOf(GOOD.summary)).toBeGreaterThan(-1);
    expect(p1.indexOf("As submitted:")).toBeGreaterThan(p1.indexOf(GOOD.summary));
    expect(p1.indexOf(input.raw.split("\n")[0]!.slice(0, 30))).toBeGreaterThan(p1.indexOf("As submitted:"));
  });
  it("is unchanged without a title", async () => {
    const t = await extract(await buildReportPdf(input));
    expect(t.pages[0]).not.toContain("As submitted:");
  });
  it("the route passes the stored title", async () => {
    const app = make(digester(async () => GOOD));
    await send(app, "POST", "/ideas", { raw: RAW });
    const { report } = await import("./pdf-fixtures.js");
    await send(app, "POST", "/reports/bikeparts/versions", { ...report, ideaId: "bikeparts", version: 1 });
    const res = await send(app, "GET", "/ideas/bikeparts/report.pdf");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("used-bicycle-parts-marketplace");
    const t = await extract(new Uint8Array(await res.arrayBuffer()));
    expect(t.pages[0]).toContain("As submitted:");
  });
});
