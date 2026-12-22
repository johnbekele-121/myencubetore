import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MIGRATIONS } from "../src/db/migrations.js";
import { ConflictError, InMemoryRepo, type Repo } from "../src/repo.js";
import { MIGRATIONS } from "../src/db/migrations.js";
import { SqliteRepo, type StoredEvent } from "../src/repo-sqlite.js";
import type { Idea, StoredVersion } from "../src/types.js";
import { patch, report1 } from "./fixtures.js";

const idea = (id = "shiftplate", userId = "u1"): Idea => ({
  id,
  userId,
  raw: "raw idea",
  stage: "dd",
  currentVersion: 0,
  createdAt: "2026-12-22T00:00:00.000Z",
});
const ver = (n: number, report = { ...report1, version: n }): StoredVersion => ({
  report,
  summary: {
    version: n,
    author: "persona:compliance",
    reason: "test",
    overall: 6.5,
    createdAt: `2026-12-22T00:00:0${n}.000Z`,
  },
  patch: patch([{ op: "set", path: "/thesis", value: "t" } as never], n - 1),
});

const impls: [string, () => Repo][] = [
  ["InMemoryRepo", () => new InMemoryRepo()],
  ["SqliteRepo", () => new SqliteRepo(":memory:")],
];

describe.each(impls)("Repo contract: %s", (_n, make) => {
  it("creates, gets and lists ideas per user", async () => {
    const r = make();
    await r.createIdea(idea("aaa"));
    await r.createIdea(idea("bbb"));
    await r.createIdea(idea("ccc", "u2"));
    expect(await r.getIdea("u1", "aaa")).toEqual(idea("aaa"));
    expect(await r.getIdea("u2", "aaa")).toBeNull();
    expect((await r.listIdeas("u1")).map((i) => i.id).sort()).toEqual(["aaa", "bbb"]);
  });

  it("setStage updates the stage", async () => {
    const r = make();
    await r.createIdea(idea());
    await r.setStage("u1", "shiftplate", "plan");
    expect((await r.getIdea("u1", "shiftplate"))?.stage).toBe("plan");
  });

  it("appendVersion happy path moves currentVersion", async () => {
    const r = make();
    await r.createIdea(idea());
    await r.appendVersion("u1", "shiftplate", ver(1));
    await r.appendVersion("u1", "shiftplate", ver(2));
    expect((await r.getIdea("u1", "shiftplate"))?.currentVersion).toBe(2);
    expect(await r.getVersion("shiftplate", 2)).toEqual(ver(2));
    expect(await r.getVersion("shiftplate", 3)).toBeNull();
  });

  it("conflicts on an existing version", async () => {
    const r = make();
    await r.createIdea(idea());
    await r.appendVersion("u1", "shiftplate", ver(1));
    await expect(r.appendVersion("u1", "shiftplate", ver(1))).rejects.toBeInstanceOf(ConflictError);
  });

  it("conflicts on a stale or skipped base and leaves state untouched", async () => {
    const r = make();
    await r.createIdea(idea());
    await expect(r.appendVersion("u1", "shiftplate", ver(2))).rejects.toBeInstanceOf(ConflictError);
    expect((await r.getIdea("u1", "shiftplate"))?.currentVersion).toBe(0);
    expect(await r.listVersions("shiftplate")).toEqual([]);
  });

  it("round-trips a large (>300 KB) report", async () => {
    const r = make();
    await r.createIdea(idea());
    const big = {
      ...report1,
      thesis: Array.from({ length: 10000 }, (_, i) => `sentence ${i} ${Math.random()}`).join(" "),
    };
    expect(JSON.stringify(big).length).toBeGreaterThan(300_000);
    await r.appendVersion("u1", "shiftplate", ver(1, big));
    expect((await r.getVersion("shiftplate", 1))?.report).toEqual(big);
  });

  it("lists versions in ascending order", async () => {
    const r = make();
    await r.createIdea(idea());
    for (const n of [1, 2, 3]) await r.appendVersion("u1", "shiftplate", ver(n));
    expect((await r.listVersions("shiftplate")).map((s) => s.version)).toEqual([1, 2, 3]);
  });

  it.skipIf(_n === "InMemoryRepo")("createIdea does not overwrite an existing idea", async () => {
    const r = make();
    await r.createIdea(idea());
    await expect(r.createIdea({ ...idea(), raw: "other" })).rejects.toBeInstanceOf(ConflictError);
    expect((await r.getIdea("u1", "shiftplate"))?.raw).toBe("raw idea");
  });
});

describe("SqliteRepo specifics", () => {
  const ev = (seq: number, ts = "2026-12-22T00:00:00.000Z"): StoredEvent => ({
    seq,
    ts,
    type: "agent.progress",
    n: seq,
  });

  it("appendEvents is idempotent and eventsSince pages by seq", () => {
    const r = new SqliteRepo(":memory:");
    expect(r.appendEvents("run1", [ev(1), ev(2), ev(3)])).toBe(3);
    expect(r.appendEvents("run1", [ev(2), ev(3), ev(4)])).toBe(1);
    r.appendEvents("run2", [ev(1)]);
    expect(r.eventsSince("run1", 0, 2).map((e) => e.seq)).toEqual([1, 2]);
    expect(r.eventsSince("run1", 2, 2).map((e) => e.seq)).toEqual([3, 4]);
    expect(r.eventsSince("run1", 4, 2)).toEqual([]);
    expect(r.eventsSince("run1", 0)[0]).toEqual(ev(1));
  });

  it("puts, updates and gets runs", () => {
    const r = new SqliteRepo(":memory:");
    expect(r.getRun("x")).toBeNull();
    const run = {
      id: "x",
      ideaId: "i",
      userId: "u1",
      state: "running",
      status: { n: 1 },
      createdAt: "t0",
      updatedAt: "t0",
    };
    r.putRun(run);
    r.putRun({ ...run, state: "done", status: { n: 2 }, updatedAt: "t1" });
    expect(r.getRun("x")).toEqual({ ...run, state: "done", status: { n: 2 }, updatedAt: "t1" });
  });

  it("purges events older than N days", () => {
    const r = new SqliteRepo(":memory:");
    const now = new Date("2026-12-22T00:00:00.000Z");
    r.appendEvents("run1", [ev(1, "2026-10-01T00:00:00.000Z"), ev(2, "2026-12-20T00:00:00.000Z")]);
    expect(r.purgeEventsOlderThan(30, now)).toBe(1);
    expect(r.eventsSince("run1", 0).map((e) => e.seq)).toEqual([2]);
  });

  describe("file database", () => {
    const dir = mkdtempSync(join(tmpdir(), "mye-sqlite-"));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "t.db");

    it("persists across reopen and migrations are idempotent", async () => {
      const a = new SqliteRepo(file);
      await a.createIdea(idea());
      await a.appendVersion("u1", "shiftplate", ver(1));
      a.appendEvents("run1", [ev(1)]);
      a.close();
      const b = new SqliteRepo(file);
      expect(await b.getIdea("u1", "shiftplate")).toMatchObject({ currentVersion: 1 });
      expect(await b.getVersion("shiftplate", 1)).toEqual(ver(1));
      expect(b.eventsSince("run1", 0)).toHaveLength(1);
      expect((b.db.prepare("SELECT count(*) AS c FROM schema_migrations").get() as { c: number }).c).toBe(MIGRATIONS.length);
      expect(b.db.pragma("journal_mode", { simple: true })).toBe("wal");
      b.close();
    });
  });
});
