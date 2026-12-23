import { inflateRawSync, crc32 } from "node:zlib";
import { beforeEach, describe, expect, it } from "vitest";
import type { BuildPlan, LaunchBundle, PrototypeSpec, Report, StageState } from "@mye/contracts";
import { createApp } from "../src/app.js";
import { MIGRATIONS } from "../src/db/migrations.js";
import { code, esc } from "../src/export.js";
import { InMemoryQaRepo } from "../src/qa-repo.js";
import { InMemoryRepo } from "../src/repo.js";
import { SqliteRepo } from "../src/repo-sqlite.js";
import { createServer } from "../src/server.js";
import { InMemoryStageRepo, MAX_ARTIFACT_VERSIONS, SqliteStageRepo } from "../src/stage-repo.js";
import { GeneratorError, httpStageGenerator, type StageGenerator } from "../src/stages.js";
import { zip } from "../src/zip.js";
import { fakeEngine, report1, seedReport } from "./fixtures.js";

const TOKEN = "fake-token-0000000000000000000000000000";
const H = { authorization: `Bearer ${TOKEN}`, "x-mye-user": "u1", "content-type": "application/json" };
const TS = "2026-12-22T00:00:00.000Z";
const HOSTILE = "<script>alert(1)</script> [click](javascript:alert(1)) ![i](x) `tick` \n# heading\n```\nfence";

const proto = (over: Partial<PrototypeSpec> = {}): PrototypeSpec => ({
  ideaId: "shiftplate",
  version: 1,
  summary: "A tiny ordering flow.",
  features: [{ id: "F1", title: "Order", description: "Order a meal", priority: "must" }],
  screens: [{ id: "S1", name: "Menu", purpose: "Pick a meal", elements: ["list"] }],
  ...over,
});
const plan = (over: Partial<BuildPlan> = {}): BuildPlan => ({
  ideaId: "shiftplate",
  version: 1,
  phases: [{ id: "P1", name: "Pilot", goal: "One hospital", weeks: 6, deliverables: ["MVP"] }],
  stack: [{ layer: "web", choice: "React", why: "Known" }],
  staffing: [{ role: "Founder", count: 1, source: "founder" }],
  finance: { surplusPln: 3000 },
  ...over,
});

class FakeGenerator implements StageGenerator {
  calls: { kind: string; input: unknown }[] = [];
  protoOut: unknown = proto({ version: 7 });
  planOut: unknown = plan({ version: 9 });
  fail: Error | undefined;
  delay?: Promise<void>;
  async prototype(input: { ideaId: string; report: Report }) {
    this.calls.push({ kind: "prototype", input });
    if (this.delay) await this.delay;
    if (this.fail) throw this.fail;
    return this.protoOut;
  }
  async plan(input: { ideaId: string; report: Report; prototype: PrototypeSpec }) {
    this.calls.push({ kind: "plan", input });
    if (this.fail) throw this.fail;
    return this.planOut;
  }
}

let app: ReturnType<typeof createApp>;
let repo: InMemoryRepo;
let stages: InMemoryStageRepo;
let qa: InMemoryQaRepo;
let gen: FakeGenerator;
const call = (path: string, init: RequestInit = {}) => app.request(`/v1${path}`, { headers: H, ...init });
const send = (method: string, path: string, body?: unknown) => call(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const post = (path: string, body: unknown = {}) => send("POST", path, body);
const put = (path: string, body: unknown) => send("PUT", path, body);
const json = async <T>(r: Response) => (await r.json()) as T;
const high = (r: Report): Report => ({ ...r, dimensions: r.dimensions.map((d) => ({ ...d, score: 9 })) });

async function setup(report: Report = high(report1), withQa = true) {
  repo = new InMemoryRepo();
  stages = new InMemoryStageRepo();
  qa = new InMemoryQaRepo();
  gen = new FakeGenerator();
  app = createApp({ repo, engine: fakeEngine, internalToken: TOKEN, newId: () => "shiftplate", ...(withQa ? { qa } : {}), stages, generator: gen, now: () => new Date(TS) });
  await post("/ideas", { raw: "Hospital canteen surplus for night-shift staff" });
  await seedReport(repo, "u1", report);
}
const moveTo = (stage: "prototype" | "plan" | "launch") => repo.setStage("u1", "shiftplate", stage);

beforeEach(() => setup());

describe("stage state and transitions", () => {
  it("GET reports the stage, the gate numbers and the reasons from the engine", async () => {
    await setup(report1); // overall below the 6.5 gate
    const s = await json<StageState>(await call("/ideas/shiftplate/stage"));
    expect(s.ideaId).toBe("shiftplate");
    expect(s.stage).toBe("dd");
    expect(s.gate.passed).toBe(false);
    expect(s.gate.threshold).toBe(6.5);
    expect(typeof s.gate.overall).toBe("number");
    expect(s.gate.reasons[0]).toMatch(/below the gate 6\.5/);
  });

  it("GET on a passing report is open for the next step; unknown idea is 404", async () => {
    const s = await json<StageState>(await call("/ideas/shiftplate/stage"));
    expect(s.gate).toMatchObject({ passed: true, reasons: [], threshold: 6.5 });
    expect((await call("/ideas/nope-idea/stage")).status).toBe(404);
  });

  it("POST dd -> prototype is refused below the gate, with the legacy fields the web reads", async () => {
    await setup(report1);
    const res = await post("/ideas/shiftplate/stage", { to: "prototype" });
    expect(res.status).toBe(409);
    const b = await json<{ reason: string; overall: number; gate: number; violations: string[] }>(res);
    expect(b).toMatchObject({ reason: "below gate", gate: 6.5 });
    expect(typeof b.overall).toBe("number");
    expect(b.violations[0]).toMatch(/below the gate/);
  });

  it("refuses dd -> prototype when too few dimensions were assessed, and says so in the state", async () => {
    const r = high(report1);
    await setup({ ...r, dimensions: r.dimensions.map((d) => ({ ...d, assessed: false })) });
    const s = await json<StageState & { gate: { verdict: string; assessed: number; total: number } }>(await call("/ideas/shiftplate/stage"));
    expect(s.gate).toMatchObject({ passed: false, verdict: "incomplete", assessed: 0, total: 2 });
    expect(s.gate.reasons).toEqual(["Report incomplete: 0 of 2 dimensions assessed. Re-run due diligence."]);
    const res = await post("/ideas/shiftplate/stage", { to: "prototype" });
    expect(res.status).toBe(409);
    expect(await json<{ error: string; reason: string }>(res)).toMatchObject({ error: "Report incomplete: 0 of 2 dimensions assessed. Re-run due diligence.", reason: "incomplete" });
    expect((await repo.getIdea("u1", "shiftplate"))!.stage).toBe("dd");
  });

  it("GET carries verdict, assessed and total on a passing report", async () => {
    const s = await json<{ gate: Record<string, unknown> }>(await call("/ideas/shiftplate/stage"));
    expect(s.gate).toMatchObject({ passed: true, verdict: "go", assessed: 2, total: 2 });
  });

  it("walks dd -> prototype -> plan -> launch, each step needing its artefact", async () => {
    const r1 = await post("/ideas/shiftplate/stage", { to: "prototype" });
    expect(r1.status).toBe(200);
    expect(await json<StageState>(r1)).toMatchObject({ stage: "prototype", gate: { passed: false, reasons: ["no saved prototype spec"] } });

    const noProto = await post("/ideas/shiftplate/stage", { to: "plan" });
    expect(noProto.status).toBe(409);
    expect((await json<{ violations: string[] }>(noProto)).violations).toEqual(["no saved prototype spec"]);

    expect((await put("/ideas/shiftplate/prototype", proto())).status).toBe(200);
    const r2 = await post("/ideas/shiftplate/stage", { to: "plan" });
    expect(await json<StageState>(r2)).toMatchObject({ stage: "plan", gate: { passed: false, reasons: ["no saved build plan"] } });

    const noPlan = await post("/ideas/shiftplate/stage", { to: "launch" });
    expect(noPlan.status).toBe(409);
    expect((await json<{ violations: string[] }>(noPlan)).violations).toEqual(["no saved build plan"]);

    expect((await put("/ideas/shiftplate/plan", plan())).status).toBe(200);
    const r3 = await post("/ideas/shiftplate/stage", { to: "launch" });
    expect(await json<StageState>(r3)).toMatchObject({ stage: "launch", gate: { passed: false, reasons: ["final stage"] } });
    expect((await call("/ideas/shiftplate")).status).toBe(200);
  });

  it("rejects skipped steps (409), unknown stages (400) and a missing report", async () => {
    expect((await post("/ideas/shiftplate/stage", { to: "plan" })).status).toBe(409);
    expect((await post("/ideas/shiftplate/stage", { to: "launch" })).status).toBe(409);
    expect((await post("/ideas/shiftplate/stage", { to: "diligence" })).status).toBe(400);
    expect((await post("/ideas/shiftplate/stage", {})).status).toBe(400);
    expect((await post("/ideas/shiftplate/stage", { to: "prototype", extra: 1 })).status).toBe(400);
    await post("/ideas", { raw: "Another idea about something else", id: "no-report" });
    const res = await post("/ideas/no-report/stage", { to: "prototype" });
    expect(res.status).toBe(409);
    expect((await json<{ violations: string[] }>(res)).violations).toEqual(["no report yet"]);
    const state = await json<StageState>(await call("/ideas/no-report/stage"));
    expect(state.gate).toEqual({ passed: false, reasons: ["no report yet"] });
  });

  it("the last stage has no next transition", async () => {
    await moveTo("launch");
    const s = await json<StageState>(await call("/ideas/shiftplate/stage"));
    expect(s.gate).toMatchObject({ passed: false, reasons: ["final stage"], overall: 9, threshold: 6.5 });
    expect((await post("/ideas/shiftplate/stage", { to: "launch" })).status).toBe(409);
  });
});

describe("prototype artefact", () => {
  it("is gated on stage >= prototype and on a report", async () => {
    expect((await post("/ideas/shiftplate/prototype")).status).toBe(409);
    expect((await put("/ideas/shiftplate/prototype", proto())).status).toBe(409);
    expect((await call("/ideas/shiftplate/prototype")).status).toBe(404);
    expect(gen.calls).toHaveLength(0);
    await post("/ideas", { raw: "Another idea about something else", id: "no-report" });
    repo.setStage("u1", "no-report", "prototype");
    expect((await post("/ideas/no-report/prototype")).status).toBe(409);
  });

  it("generates through the generator; the api assigns ideaId and version", async () => {
    await moveTo("prototype");
    const res = await post("/ideas/shiftplate/prototype");
    expect(res.status).toBe(201);
    const p = await json<PrototypeSpec>(res);
    expect(p).toMatchObject({ ideaId: "shiftplate", version: 1 }); // the generator said 7
    expect(gen.calls[0]).toMatchObject({ kind: "prototype", input: { ideaId: "shiftplate", report: { ideaId: "shiftplate" } } });
    expect(await json<PrototypeSpec>(await call("/ideas/shiftplate/prototype"))).toEqual(p);
  });

  it("versions append-only: generate, edit, regenerate", async () => {
    await moveTo("prototype");
    await post("/ideas/shiftplate/prototype");
    const edited = await put("/ideas/shiftplate/prototype", proto({ version: 99, summary: "Edited by the founder." }));
    expect(edited.status).toBe(200);
    expect(await json<PrototypeSpec>(edited)).toMatchObject({ version: 2, summary: "Edited by the founder." });
    expect((await json<PrototypeSpec>(await post("/ideas/shiftplate/prototype"))).version).toBe(3);
    expect((await json<PrototypeSpec>(await call("/ideas/shiftplate/prototype"))).version).toBe(3);
    expect(stages.list("shiftplate", "prototype").map((v) => v.version)).toEqual([1, 2, 3]);
  });

  it("PUT validates against PrototypeSpec", async () => {
    await moveTo("prototype");
    const bad = async (body: unknown, status: number) => expect((await put("/ideas/shiftplate/prototype", body)).status).toBe(status);
    await bad({ ...proto(), features: [{ id: "F1", title: "t", description: "d", priority: "urgent" }] }, 400);
    await bad({ ...proto(), extra: 1 }, 400);
    await bad({ ideaId: "shiftplate" }, 400);
    await bad({ ...proto(), summary: "x".repeat(2001) }, 400);
    await bad({ ...proto(), features: Array.from({ length: 51 }, (_, i) => ({ id: `F${i}`, title: "t", description: "d", priority: "could" })) }, 400);
    await bad({ ...proto(), ideaId: "other-idea" }, 422);
    await bad(
      proto({ features: [{ id: "F1", title: "a", description: "d", priority: "must" }, { id: "F1", title: "b", description: "d", priority: "must" }] }),
      422,
    );
    await bad("nope", 400);
    expect((await call("/ideas/shiftplate/prototype")).status).toBe(404); // nothing was stored
    const res = await call("/ideas/shiftplate/prototype", { method: "PUT", body: "{" });
    expect(res.status).toBe(400);
  });

  it("maps generator failures and refuses invalid generator output", async () => {
    await moveTo("prototype");
    for (const [err, status] of [
      [new GeneratorError(429, "daily token budget reached"), 429],
      [new GeneratorError(503, "no model provider available"), 503],
      [new GeneratorError(504, "generation timed out"), 504],
      [new GeneratorError(502, "stage generator unreachable"), 502],
    ] as const) {
      gen.fail = err;
      const res = await post("/ideas/shiftplate/prototype");
      expect(res.status).toBe(status);
      expect((await json<{ error: string }>(res)).error).toBe(err.message);
    }
    gen.fail = new Error("boom");
    expect((await post("/ideas/shiftplate/prototype")).status).toBe(500);
    gen.fail = undefined;
    gen.protoOut = { summary: "no features" };
    const invalid = await post("/ideas/shiftplate/prototype");
    expect(invalid.status).toBe(502);
    expect(stages.latest("shiftplate", "prototype")).toBeNull();
  });

  it("refuses a second generation while one runs", async () => {
    await moveTo("prototype");
    let release!: () => void;
    gen.delay = new Promise<void>((r) => (release = r));
    const first = post("/ideas/shiftplate/prototype");
    await new Promise((r) => setTimeout(r, 10));
    expect((await post("/ideas/shiftplate/prototype")).status).toBe(409);
    release();
    expect((await first).status).toBe(201);
  });

  it("answers 501 when artefacts or the generator are not wired", async () => {
    const bare = createApp({ repo, engine: fakeEngine, internalToken: TOKEN });
    const c = (m: string, p: string, b?: unknown) => bare.request(`/v1${p}`, { method: m, headers: H, ...(b ? { body: JSON.stringify(b) } : {}) });
    expect((await c("GET", "/ideas/shiftplate/prototype")).status).toBe(501);
    expect((await c("POST", "/ideas/shiftplate/prototype")).status).toBe(501);
    expect((await c("PUT", "/ideas/shiftplate/plan", plan())).status).toBe(501);
    const noGen = createApp({ repo, engine: fakeEngine, internalToken: TOKEN, stages });
    await moveTo("prototype");
    expect((await noGen.request("/v1/ideas/shiftplate/prototype", { method: "POST", headers: H, body: "{}" })).status).toBe(501);
    // gates still work without a store (nothing is saved)
    const state = await json<StageState>(await c("GET", "/ideas/shiftplate/stage"));
    expect(state.gate.reasons).toEqual(["no saved prototype spec"]);
  });
});

describe("plan artefact", () => {
  beforeEach(async () => {
    await moveTo("plan");
  });

  it("needs stage >= plan and a saved prototype", async () => {
    await moveTo("prototype");
    expect((await post("/ideas/shiftplate/plan")).status).toBe(409);
    expect((await put("/ideas/shiftplate/plan", plan())).status).toBe(409);
    await moveTo("plan");
    const res = await post("/ideas/shiftplate/plan");
    expect(res.status).toBe(409);
    expect((await json<{ violations: string[] }>(res)).violations).toEqual(["generate or save a prototype first"]);
    expect((await call("/ideas/shiftplate/plan")).status).toBe(404);
  });

  it("generates from the latest report and prototype, then versions", async () => {
    await put("/ideas/shiftplate/prototype", proto({ summary: "Latest prototype" }));
    const res = await post("/ideas/shiftplate/plan");
    expect(res.status).toBe(201);
    expect(await json<BuildPlan>(res)).toMatchObject({ ideaId: "shiftplate", version: 1, finance: { surplusPln: 3000 } });
    expect(gen.calls.at(-1)).toMatchObject({ kind: "plan", input: { prototype: { summary: "Latest prototype", version: 1 } } });
    const edited = await put("/ideas/shiftplate/plan", plan({ phases: [{ id: "P1", name: "Edited", goal: "g", weeks: 3, deliverables: [] }] }));
    expect(await json<BuildPlan>(edited)).toMatchObject({ version: 2, phases: [{ name: "Edited" }] });
    expect((await json<BuildPlan>(await call("/ideas/shiftplate/plan"))).version).toBe(2);
  });

  it("stage state reports artefact versions, their basis and staleness", async () => {
    expect((await json<StageState>(await call("/ideas/shiftplate/stage"))).artifacts).toBeUndefined();
    await post("/ideas/shiftplate/prototype");
    await post("/ideas/shiftplate/plan");
    let st = await json<StageState>(await call("/ideas/shiftplate/stage"));
    expect(st.artifacts).toEqual({
      prototype: { version: 1, basedOnReport: 1, stale: false },
      plan: { version: 1, basedOnPrototype: 1, basedOnReport: 1, stale: false },
    });
    await post("/ideas/shiftplate/prototype"); // a newer prototype makes the plan stale
    st = await json<StageState>(await call("/ideas/shiftplate/stage"));
    expect(st.artifacts?.prototype).toEqual({ version: 2, basedOnReport: 1, stale: false });
    expect(st.artifacts?.plan?.stale).toBe(true);
  });

  it("PUT keeps the engine's finance block: edits cannot change it", async () => {
    await put("/ideas/shiftplate/prototype", proto());
    await post("/ideas/shiftplate/plan");
    const forged = await put("/ideas/shiftplate/plan", plan({ finance: { surplusPln: 999999 } }));
    expect((await json<BuildPlan>(forged)).finance).toEqual({ surplusPln: 3000 });
    // a plan stored without finance stays without it
    gen.planOut = (({ finance: _f, ...rest }) => rest)(plan());
    await post("/ideas/shiftplate/plan");
    const again = await put("/ideas/shiftplate/plan", plan({ finance: { surplusPln: 1 } }));
    expect((await json<BuildPlan>(again)).finance).toBeUndefined();
  });

  it("PUT validates against BuildPlan", async () => {
    await put("/ideas/shiftplate/prototype", proto());
    const bad = async (body: unknown, status: number) => expect((await put("/ideas/shiftplate/plan", body)).status).toBe(status);
    await bad(plan({ phases: [{ id: "P1", name: "n", goal: "g", weeks: 0, deliverables: [] }] }), 400);
    await bad(plan({ phases: [{ id: "P1", name: "n", goal: "g", weeks: 53, deliverables: [] }] }), 400);
    await bad(plan({ staffing: [{ role: "r", count: 1, source: "magic" as never }] }), 400);
    await bad(plan({ ideaId: "other-idea" }), 422);
    await bad(plan({ phases: [{ id: "P1", name: "a", goal: "g", weeks: 1, deliverables: [] }, { id: "P1", name: "b", goal: "g", weeks: 1, deliverables: [] }] }), 422);
    await bad({ ...plan(), extra: true }, 400);
    expect(stages.latest("shiftplate", "plan")).toBeNull();
  });

  it("refuses invalid generator output and maps generator errors", async () => {
    await put("/ideas/shiftplate/prototype", proto());
    gen.planOut = { phases: [], stack: [], staffing: [] , ideaId: "shiftplate", version: 1 };
    gen.planOut = plan({ phases: [{ id: "P1", name: "n", goal: "g", weeks: 99, deliverables: [] }] });
    expect((await post("/ideas/shiftplate/plan")).status).toBe(502);
    gen.fail = new GeneratorError(429, "daily token budget reached");
    expect((await post("/ideas/shiftplate/plan")).status).toBe(429);
  });
});

/* ---------- zip reader (pure TS, independent of the writer) ---------- */
interface Entry {
  path: string;
  method: number;
  crc: number;
  csize: number;
  usize: number;
  data: Buffer;
}
function readZip(buf: Buffer): Entry[] {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  expect(eocd).toBeGreaterThanOrEqual(0);
  const count = buf.readUInt16LE(eocd + 10);
  expect(buf.readUInt16LE(eocd + 8)).toBe(count);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOff = buf.readUInt32LE(eocd + 16);
  expect(cdOff + cdSize).toBe(eocd);
  const out: Entry[] = [];
  let p = cdOff;
  for (let n = 0; n < count; n++) {
    expect(buf.readUInt32LE(p)).toBe(0x02014b50);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const elen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const lho = buf.readUInt32LE(p + 42);
    const path = buf.subarray(p + 46, p + 46 + nlen).toString("utf8");
    expect(buf.readUInt32LE(lho)).toBe(0x04034b50);
    const lnlen = buf.readUInt16LE(lho + 26);
    const lelen = buf.readUInt16LE(lho + 28);
    expect(buf.subarray(lho + 30, lho + 30 + lnlen).toString("utf8")).toBe(path);
    expect(buf.readUInt32LE(lho + 14)).toBe(crc);
    const raw = buf.subarray(lho + 30 + lnlen + lelen, lho + 30 + lnlen + lelen + csize);
    const data = method === 8 ? inflateRawSync(raw) : Buffer.from(raw);
    out.push({ path, method, crc, csize, usize, data });
    p += 46 + nlen + elen + clen;
  }
  expect(p).toBe(eocd);
  return out;
}

const EXPECTED_FILES = ["README.md", "docs/report.md", "docs/prototype.md", "docs/build-plan.md", "docs/assumptions.md", "docs/questions.md", ".gitignore", "LICENSE", "src/README.md"];

describe("zip writer", () => {
  it("round-trips files with correct CRCs, both stored and deflated", () => {
    const big = "hello world ".repeat(500);
    const files = [
      { path: "a.txt", data: "tiny" },
      { path: "dir/b.txt", data: big },
      { path: "empty.txt", data: "" },
      { path: "bin/c.bin", data: new Uint8Array([0, 255, 1, 2, 3, 250]) },
      { path: "dir/ünï.txt", data: "x" },
    ].filter((f) => f.path !== "dir/ünï.txt");
    const entries = readZip(zip(files));
    expect(entries.map((e) => e.path)).toEqual(files.map((f) => f.path));
    for (const [i, e] of entries.entries()) {
      const src = Buffer.from(files[i]!.data as string);
      expect(e.data.equals(src)).toBe(true);
      expect(e.crc).toBe(crc32(src));
      expect(e.usize).toBe(src.length);
    }
    expect(entries[1]!.method).toBe(8);
    expect(entries[1]!.csize).toBeLessThan(entries[1]!.usize);
    expect(entries[0]!.method).toBe(0);
  });

  it("is deterministic and an empty archive is valid", () => {
    expect(zip([{ path: "a.txt", data: "x" }]).equals(zip([{ path: "a.txt", data: "x" }]))).toBe(true);
    expect(readZip(zip([]))).toEqual([]);
  });

  it("refuses unsafe, duplicate, oversized or too many entries", () => {
    for (const path of ["../evil.txt", "/abs.txt", "a/../b.txt", "a\\b.txt", "", "dir/", "x<y>.txt", "a..b"]) {
      expect(() => zip([{ path, data: "x" }]), path).toThrow(/invalid bundle path/);
    }
    expect(() => zip([{ path: "a.txt", data: "x" }, { path: "a.txt", data: "y" }])).toThrow(/duplicate/);
    expect(() => zip(Array.from({ length: 201 }, (_, i) => ({ path: `f${i}.txt`, data: "x" })))).toThrow(/too many/);
    expect(() => zip([{ path: "big.bin", data: new Uint8Array(9 * 1024 * 1024) }])).toThrow(/too large/);
  });
});

describe("launch export", () => {
  async function ready() {
    await moveTo("plan");
    await put("/ideas/shiftplate/prototype", proto());
    expect((await post("/ideas/shiftplate/plan")).status).toBe(201);
  }

  it("is gated on stage >= plan and on saved artefacts", async () => {
    for (const p of ["/ideas/shiftplate/launch", "/ideas/shiftplate/launch/export"]) expect((await call(p)).status).toBe(409);
    await moveTo("plan");
    const res = await call("/ideas/shiftplate/launch/export");
    expect(res.status).toBe(409);
    expect((await json<{ violations: string[] }>(res)).violations).toEqual(["no saved prototype spec", "no saved build plan"]);
    expect((await call("/ideas/nope-idea/launch/export")).status).toBe(404);
  });

  it("exports a valid zip with the expected files and real content", async () => {
    await ready();
    const res = await call("/ideas/shiftplate/launch/export?format=zip");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="shiftplate-launch.zip"');
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const buf = Buffer.from(await res.arrayBuffer());
    const entries = readZip(buf);
    expect(entries.map((e) => e.path)).toEqual(EXPECTED_FILES);
    for (const e of entries) {
      expect(crc32(e.data)).toBe(e.crc);
      expect(e.data.length).toBe(e.usize);
    }
    const text = (p: string) => entries.find((e) => e.path === p)!.data.toString("utf8");
    expect(text("README.md")).toContain("Hospital canteen surplus");
    expect(text("README.md")).toContain("passed");
    expect(text("docs/build-plan.md")).toContain("Pilot");
    expect(text("docs/build-plan.md")).toContain("surplusPln");
    expect(text("docs/prototype.md")).toContain("Order");
    expect(text("docs/assumptions.md")).toContain("A4");
    expect(text("docs/report.md")).toContain("Competition");
    // default format is zip, and the bytes are deterministic
    const again = Buffer.from(await (await call("/ideas/shiftplate/launch/export")).arrayBuffer());
    expect(again.equals(buf)).toBe(true);
  });

  it("exports one markdown document", async () => {
    await ready();
    const res = await call("/ideas/shiftplate/launch/export?format=markdown");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="shiftplate-launch.md"');
    const md = await res.text();
    for (const f of ["README.md", "docs/report.md", "docs/build-plan.md", "docs/questions.md"]) expect(md).toContain(`\`${f}\``);
    expect(md).not.toContain(".gitignore");
  });

  it("returns a manifest of the files and their sizes", async () => {
    await ready();
    const zipManifest = await json<LaunchBundle>(await call("/ideas/shiftplate/launch"));
    expect(zipManifest).toMatchObject({ ideaId: "shiftplate", createdAt: TS, format: "zip" });
    expect(zipManifest.files.map((f) => f.path)).toEqual(EXPECTED_FILES);
    const entries = readZip(Buffer.from(await (await call("/ideas/shiftplate/launch/export")).arrayBuffer()));
    expect(zipManifest.files.map((f) => f.bytes)).toEqual(entries.map((e) => e.usize));
    const mdManifest = await json<LaunchBundle>(await call("/ideas/shiftplate/launch?format=markdown"));
    expect(mdManifest.format).toBe("markdown");
    expect(mdManifest.files).toHaveLength(1);
    expect(mdManifest.files[0]!.bytes).toBe(Buffer.byteLength(await (await call("/ideas/shiftplate/launch/export?format=markdown")).text()));
    expect((await call("/ideas/shiftplate/launch?format=pdf")).status).toBe(422);
    expect((await call("/ideas/shiftplate/launch/export?format=pdf")).status).toBe(422);
  });

  it("lists only open questions", async () => {
    await ready();
    const rubric: [string, string, string, string] = ["a", "b", "c", "d"];
    const ids = qa.addQuestions("shiftplate", [{ by: "compliance", dimension: "regulatory", question: "Who carries the liability?", why: "Needed", rubric }, { by: "market", dimension: "market", question: "How big is the segment?", why: "Sizing", rubric }], TS, (() => { let n = 0; return () => `q-${++n}`; })());
    qa.recordAnswer("shiftplate", ids[1]!.id, { answer: "x", answeredAt: TS, verdict: { questionId: ids[1]!.id, verdict: "accepted", summary: "ok", checks: rubric.map((check) => ({ check, passed: true, note: "" })) as never } }, "accepted");
    const md = await (await call("/ideas/shiftplate/launch/export?format=markdown")).text();
    expect(md).toContain("Who carries the liability");
    expect(md).not.toContain("How big is the segment");
  });

  it("works without a Q&A store", async () => {
    await setup(high(report1), false);
    await ready();
    const md = await (await call("/ideas/shiftplate/launch/export?format=markdown")).text();
    expect(md).toContain("_None._");
  });
});

describe("hostile text is neutralised in exports", () => {
  const short = "<script>[x](javascript:a)";
  const evil = "<script>alert(1)</script> [click](javascript:alert(1)) ![img](http://x/y.png) <img src=x onerror=alert(1)>";

  it("esc: no raw HTML, links, images, headings or fences survive", () => {
    const out = esc(HOSTILE);
    expect(out).not.toMatch(/[<>]/);
    expect(out).not.toContain("](");
    expect(out).not.toContain("\n");
    expect(out).toContain("&lt;script&gt;");
    expect(out).toContain("\\]\\(javascript:");
    expect(out).toContain("\\`\\`\\`");
    expect(esc("# heading")).toBe("\\# heading");
    expect(esc("- item")).toBe("\\- item");
    expect(esc("1. item")).not.toMatch(/^1\./);
    expect(esc("a | b")).toBe("a \\| b");
    expect(esc("&lt;already&gt;")).toBe("&amp;lt;already&amp;gt;");
    expect(esc(undefined)).toBe("");
    expect(esc(42)).toBe("42");
  });

  it("code: the delimiter outgrows any backtick run", () => {
    expect(code("a`b")).toBe("``a`b``");
    expect(code("`edge`")).toBe("`` `edge` ``");
    expect(code("x``y```z")).toBe("````x``y```z````");
    expect(code("plain")).toBe("`plain`");
    expect(code("line\nbreak")).toBe("`line break`");
  });

  it("report, prototype, plan, idea and question text never produce markup in either format", async () => {
    const hostileReport: Report = {
      ...high(report1),
      thesis: evil,
      findings: [{ id: "finding:compliance:0", persona: "compliance", text: evil, grounding: { kind: "cited", sourceIds: [5] } }, { id: "finding:compliance:1", persona: "compliance", text: evil, grounding: { kind: "estimate", method: evil } }],
      assumptions: [{ id: "A4", text: evil, status: "open" }],
      sources: [{ ...report1.sources[0]!, title: evil, publisher: evil, url: "https://x.dev/a_b*c(1)" }],
    };
    await setup(hostileReport);
    await moveTo("plan");
    expect((await put("/ideas/shiftplate/prototype", proto({ summary: evil, features: [{ id: "F1", title: evil, description: evil, priority: "must" }], screens: [{ id: "S1", name: evil, purpose: evil, elements: [evil] }] }))).status).toBe(200);
    expect((await put("/ideas/shiftplate/plan", plan({ phases: [{ id: "P1", name: evil, goal: evil, weeks: 1, deliverables: [evil] }], stack: [{ layer: short, choice: evil, why: evil }], staffing: [{ role: short, count: 1, source: "hire" }] }))).status).toBe(200);
    qa.addQuestions("shiftplate", [{ by: "compliance", dimension: "regulatory", question: evil, why: evil, rubric: ["a", "b", "c", "d"] }], TS, () => "q-1");
    const md = await (await call("/ideas/shiftplate/launch/export?format=markdown")).text();
    const entries = readZip(Buffer.from(await (await call("/ideas/shiftplate/launch/export?format=zip")).arrayBuffer()));
    const docs = [md, ...entries.filter((e) => e.path.endsWith(".md")).map((e) => e.data.toString("utf8"))];
    for (const doc of docs) {
      // strip code spans (their content is inert) and the one fenced JSON block, then no markup may remain
      const outside = doc.replace(/```json[\s\S]*?```/g, "").replace(/(`+)[^\n]*?\1/g, "");
      expect(outside).not.toMatch(/<[a-zA-Z/!]/);
      expect(outside).not.toContain("](");
      expect(outside).not.toMatch(/(^|[^\\])[[\]]\(/);
      expect(outside).not.toMatch(/^#+ .*[^\\]\[/m);
    }
    expect(md).toContain("&lt;script&gt;");
    expect(md).not.toContain("<script");
    expect(md).not.toContain("<img");
  });
});

describe("httpStageGenerator", () => {
  const input = { ideaId: "shiftplate", report: report1 };
  const make = (fetchImpl: typeof fetch) => httpStageGenerator({ agentsUrl: "http://127.0.0.1:4600/", internalToken: TOKEN, fetch: fetchImpl });
  const reply = (status: number, body: unknown = {}) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

  it("posts to the internal routes with the bearer token", async () => {
    const seen: { url: string; auth: string | null; body: unknown }[] = [];
    const g = make((async (url: string, init: RequestInit) => {
      seen.push({ url, auth: new Headers(init.headers).get("authorization"), body: JSON.parse(init.body as string) });
      return new Response(JSON.stringify(proto()), { status: 200 });
    }) as unknown as typeof fetch);
    expect(await g.prototype(input)).toEqual(proto());
    await g.plan({ ...input, prototype: proto() });
    expect(seen.map((s) => s.url)).toEqual(["http://127.0.0.1:4600/internal/stages/prototype", "http://127.0.0.1:4600/internal/stages/plan"]);
    expect(seen[0]).toMatchObject({ auth: `Bearer ${TOKEN}`, body: { ideaId: "shiftplate" } });
  });

  it("maps upstream failures to generic errors without upstream text", async () => {
    for (const [status, expected] of [[429, 429], [503, 503], [504, 504], [422, 502], [500, 502]] as const) {
      const err = await make(reply(status, { error: "sk-test-0000000000000000 provider said no" })).prototype(input).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(GeneratorError);
      expect((err as GeneratorError).status).toBe(expected);
      expect((err as GeneratorError).message).not.toContain("sk-test");
    }
    const down = await make((async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch).plan({ ...input, prototype: proto() }).catch((e: unknown) => e);
    expect(down).toMatchObject({ status: 502, message: "stage generator unreachable" });
    const badJson = await make((async () => new Response("<html>", { status: 200 })) as unknown as typeof fetch).prototype(input).catch((e: unknown) => e);
    expect(badJson).toMatchObject({ status: 502 });
  });
});

describe("stage repo and wiring", () => {
  it("InMemoryStageRepo and SqliteStageRepo behave the same", () => {
    const sqlite = new SqliteRepo(":memory:");
    for (const r of [new InMemoryStageRepo(), new SqliteStageRepo(sqlite.db)]) {
      expect(r.latest("i-1", "plan")).toBeNull();
      const a = r.append("i-1", "plan", TS, (v) => ({ v }));
      const b = r.append("i-1", "plan", TS, (v) => ({ v }));
      r.append("i-1", "prototype", TS, (v) => ({ v, kind: "p" }));
      expect(a).toMatchObject({ version: 1, json: { v: 1 } });
      expect(b?.version).toBe(2);
      expect(r.latest("i-1", "plan")).toMatchObject({ version: 2, json: { v: 2 }, createdAt: TS });
      expect(r.latest("i-1", "prototype")?.json).toEqual({ v: 1, kind: "p" });
      expect(r.list("i-1", "plan")).toEqual([{ version: 1, createdAt: TS }, { version: 2, createdAt: TS }]);
      expect(r.latest("i-2", "plan")).toBeNull();
    }
  });

  it("stops growing at the version cap", () => {
    const sqlite = new SqliteRepo(":memory:");
    for (const r of [new InMemoryStageRepo(), new SqliteStageRepo(sqlite.db)]) {
      for (let i = 0; i < MAX_ARTIFACT_VERSIONS; i++) expect(r.append("i-1", "plan", TS, () => ({}))).not.toBeNull();
      expect(r.append("i-1", "plan", TS, () => ({}))).toBeNull();
    }
  });

  it("the migration creates stage_artifacts and is idempotent", () => {
    expect(MIGRATIONS.some((m) => m.includes("stage_artifacts"))).toBe(true);
    const sqlite = new SqliteRepo(":memory:");
    expect(() => sqlite.db.exec(MIGRATIONS.find((m) => m.includes("stage_artifacts"))!)).not.toThrow();
  });

  it("createServer wires the routes onto SQLite (generation via the agents URL)", async () => {
    const repo = new SqliteRepo(":memory:");
    const server = createServer({
      repo,
      engine: fakeEngine,
      internalToken: TOKEN,
      port: 4500,
      fetch: (async (url: string) => new Response(JSON.stringify(url.endsWith("/prototype") ? proto() : plan()), { status: 200 })) as unknown as typeof fetch,
    });
    const hdr = { ...H, host: "127.0.0.1:4500" };
    const call2 = (m: string, p: string, b?: unknown) => server.app.request(p, { method: m, headers: hdr, ...(b ? { body: JSON.stringify(b) } : {}) });
    await call2("POST", "/v1/ideas", { raw: "Hospital canteen surplus for night-shift staff", id: "shiftplate" });
    await seedReport(repo, "u1", high(report1));
    expect((await call2("POST", "/v1/ideas/shiftplate/stage", { to: "prototype" })).status).toBe(200);
    expect((await call2("POST", "/v1/ideas/shiftplate/prototype")).status).toBe(201);
    expect((await call2("POST", "/v1/ideas/shiftplate/stage", { to: "plan" })).status).toBe(200);
    expect((await call2("POST", "/v1/ideas/shiftplate/plan")).status).toBe(201);
    expect((await call2("GET", "/v1/ideas/shiftplate/launch/export")).status).toBe(200);
    server.relay.close();
    repo.close();
  });
});

describe("finance and provenance of edited plans", () => {
  async function planReady() {
    await moveTo("plan");
    await put("/ideas/shiftplate/prototype", proto());
    expect((await post("/ideas/shiftplate/plan")).status).toBe(201);
  }

  it("PUT keeps finance only while phases and staffing are unchanged", async () => {
    await planReady();
    const same = await put("/ideas/shiftplate/plan", plan({ stack: [{ layer: "web", choice: "Vue", why: "Edited" }], finance: { surplusPln: 1 } }));
    expect((await json<BuildPlan>(same)).finance).toEqual({ surplusPln: 3000 });
    const phases = await put("/ideas/shiftplate/plan", plan({ phases: [{ id: "P1", name: "Pilot", goal: "One hospital", weeks: 7, deliverables: ["MVP"] }] }));
    expect((await json<BuildPlan>(phases)).finance).toBeUndefined();
    // once dropped it does not come back
    const later = await put("/ideas/shiftplate/plan", plan({ phases: [{ id: "P1", name: "Pilot", goal: "One hospital", weeks: 7, deliverables: ["MVP"] }] }));
    expect((await json<BuildPlan>(later)).finance).toBeUndefined();
  });

  it("PUT drops finance when the staffing changes", async () => {
    await planReady();
    const res = await put("/ideas/shiftplate/plan", plan({ staffing: [{ role: "Founder", count: 2, source: "founder" }] }));
    expect((await json<BuildPlan>(res)).finance).toBeUndefined();
  });

  it("records the prototype and report versions a plan was generated from", async () => {
    await planReady();
    expect(stages.latest("shiftplate", "prototype")!.basis).toEqual({ reportVersion: 1 });
    expect(stages.latest("shiftplate", "plan")!.basis).toEqual({ prototypeVersion: 1, reportVersion: 1 });
    await put("/ideas/shiftplate/plan", plan({ summary: undefined } as never));
    expect(stages.latest("shiftplate", "plan")!.basis).toEqual({ prototypeVersion: 1, reportVersion: 1 });
  });

  const exportMd = async () => (await call("/ideas/shiftplate/launch/export?format=markdown")).text();

  it("the export names the versions and the finance caption", async () => {
    await planReady();
    const md = await exportMd();
    expect(md).toContain("Plan generated from prototype v1 / report v1.");
    expect(md).toContain("Prototype generated from report v1.");
    expect(md).toContain("Finance engine output for the generated plan.");
    expect(md).not.toContain("Warning");
  });

  it("the export warns when the prototype or the report moved on", async () => {
    await planReady();
    await put("/ideas/shiftplate/prototype", proto({ summary: "Edited later" }));
    stages.append("shiftplate", "prototype", TS, (v) => ({ ...proto(), version: v }), { reportVersion: 1 });
    const res = await post("/reports/shiftplate/patches", {
      ideaId: "shiftplate",
      baseVersion: 1,
      author: { kind: "founder", id: "me" },
      reason: "edit",
      ops: [{ op: "setThesis", thesis: "A new thesis for the idea." }],
    });
    expect(res.status).toBe(201);
    const md = await exportMd();
    expect(md).toContain("Warning: the latest prototype is v3, newer than the one this was generated from.");
    expect(md).toContain("Warning: the latest report is v2, newer than the one this was generated from.");
  });

  it("omits the finance section when the plan has none", async () => {
    await planReady();
    await put("/ideas/shiftplate/plan", plan({ staffing: [{ role: "Founder", count: 3, source: "hire" }] }));
    const md = await exportMd();
    expect(md).not.toContain("## Finance");
    expect(md).not.toContain("Finance engine output");
  });
});

describe("setStage compare-and-set", () => {
  it("only moves from the expected stage", async () => {
    const mem = new InMemoryRepo();
    const sqlite = new SqliteRepo(":memory:");
    for (const r of [mem, sqlite]) {
      await r.createIdea({ id: "i-1", userId: "u1", raw: "an idea long enough", stage: "dd", currentVersion: 0, createdAt: TS });
      expect(await r.setStage("u1", "i-1", "prototype", "plan")).toBe(false);
      expect((await r.getIdea("u1", "i-1"))!.stage).toBe("dd");
      expect(await r.setStage("u1", "i-1", "prototype", "dd")).toBe(true);
      expect(await r.setStage("u1", "i-1", "plan")).toBe(true);
      expect(await r.setStage("u1", "missing-idea", "plan")).toBe(false);
    }
  });

  it("a concurrent change makes the transition a 409", async () => {
    const real = repo.setStage.bind(repo);
    repo.setStage = async (u, i, to, expected) => {
      await real(u, i, "prototype"); // someone else got there first
      return real(u, i, to, expected);
    };
    const res = await post("/ideas/shiftplate/stage", { to: "prototype" });
    expect(res.status).toBe(409);
    expect((await json<{ error: string }>(res)).error).toMatch(/changed concurrently/);
  });
});

describe("autolinks", () => {
  it("esc breaks http, https, www and e-mail autolinks", () => {
    const out = esc("see http://evil.example/x https://evil.example www.evil.example mail me@evil.example");
    expect(out).not.toMatch(/https?:\/\/[a-z]/);
    expect(out).not.toMatch(/www\.[a-z]/i);
    expect(out).not.toMatch(/[a-z]@[a-z]/);
    expect(out).toContain("http://\u200bevil.example");
    expect(out).toContain("www\u200b.evil.example");
    expect(out).toContain("me\u200b@evil.example");
  });
});
