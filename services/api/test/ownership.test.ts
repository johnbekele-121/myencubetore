import { beforeEach, describe, expect, it } from "vitest";
import type { Finding, Report, ReportPatch } from "@mye/contracts";
import { createApp } from "../src/app.js";
import { WasmEngineClient } from "../src/engine.js";
import { founderViolations, ownershipViolations, systemViolations } from "../src/ownership.js";
import { InMemoryRepo } from "../src/repo.js";
import { patch, report1 } from "./fixtures.js";

type Persona = Finding["persona"];
const TOKEN = "fake-token-0000000000000000000000000000";
const as = (id: string, ops: ReportPatch["ops"], kind: "persona" | "founder" | "system" = "persona"): ReportPatch => ({
  ...patch(ops),
  author: { kind, id },
});
const finding = (persona: Persona, dimension?: string) => ({
  op: "addFinding" as const,
  finding: { id: `finding:${persona}:0`, persona, text: "a claim", ...(dimension ? { dimension } : {}), grounding: { kind: "estimate" as const, method: "desk estimate" } },
});
const withFindings: Report = { ...report1, findings: [{ id: "finding:intel:0", persona: "intel", text: "theirs", grounding: { kind: "estimate", method: "desk estimate" } } as never] };

describe("ownershipViolations", () => {
  it("allows a persona to touch its own dimension", () => {
    expect(ownershipViolations(report1, as("compliance", [{ op: "adjustScore", dimension: "regulatory", delta: 0.5, evidence: "e" }, finding("compliance", "regulatory")]))).toEqual([]);
  });
  it("rejects another persona's dimension", () => {
    const v = ownershipViolations(report1, as("compliance", [{ op: "adjustScore", dimension: "competition", delta: 0.5, evidence: "e" }]));
    expect(v).toHaveLength(1);
    expect(v[0]).toContain("owned by intel");
  });
  it("lets an answer finding land on another persona's dimension only when the asker owns none", () => {
    const answered = (persona: Persona, dimension: string) => {
      const op = finding(persona, dimension);
      return as(persona, [{ ...op, finding: { ...op.finding, answer: { questionId: "q-1", verdict: "accepted" as const } } }]);
    };
    expect(ownershipViolations(report1, answered("redteam", "regulatory"))).toEqual([]);
    expect(ownershipViolations(report1, answered("compliance", "regulatory"))).toEqual([]);
    expect(ownershipViolations(report1, answered("compliance", "competition"))[0]).toContain("owned by intel");
    expect(ownershipViolations(report1, answered("redteam", "nope"))[0]).toContain("unknown dimension");
    // without the API's answer stamp a finding never crosses owners, whoever wrote it
    expect(ownershipViolations(report1, as("redteam", [finding("redteam", "regulatory")]))[0]).toContain("owned by compliance");
  });
  it("rejects unknown dimensions and findings attributed to someone else", () => {
    expect(ownershipViolations(report1, as("compliance", [{ op: "setScore", dimension: "nope", score: 5 }]))[0]).toContain("unknown dimension");
    expect(ownershipViolations(report1, as("compliance", [finding("intel")]))[0]).toContain("is not compliance");
  });
  it("lets only intake set thesis and assumption text", () => {
    const thesis = [{ op: "setThesis", thesis: "A long enough thesis." }] as ReportPatch["ops"];
    expect(ownershipViolations(report1, as("intake", thesis))).toEqual([]);
    expect(ownershipViolations(report1, as("compliance", thesis))).toHaveLength(1);
    const text = [{ op: "setAssumption", assumptionId: "A5", status: "open", text: "some text" }] as ReportPatch["ops"];
    expect(ownershipViolations(report1, as("intake", text))).toEqual([]);
    expect(ownershipViolations(report1, as("compliance", text))).toHaveLength(1);
    expect(ownershipViolations(report1, as("compliance", [{ op: "setAssumption", assumptionId: "A4", status: "pass" }]))).toEqual([]);
  });
  it("lets personas remove only their own findings", () => {
    const rm = [{ op: "removeFinding", findingId: "finding:intel:0" }] as ReportPatch["ops"];
    expect(ownershipViolations(withFindings, as("intel", rm))).toEqual([]);
    expect(ownershipViolations(withFindings, as("compliance", rm))[0]).toContain("written by intel");
  });
  it("never lets a persona set the scenario", () => {
    expect(ownershipViolations(report1, as("intake", [{ op: "setScenario", scenario: { market: "US", funding: "bootstrapped" } }]))).toHaveLength(1);
  });
  const want = (capability: "legal" | "ops" | "ai", critical: boolean) => ({ capability, level: "strong" as const, critical, reason: "synthetic reason" });
  const setFit: ReportPatch["ops"] = [{ op: "setFitRequirements", requirements: [want("legal", true), want("ops", false), want("ai", false)] }];
  it("lets only the intake persona set the fit requirements", () => {
    expect(ownershipViolations(report1, as("intake", setFit))).toEqual([]);
    for (const id of ["founder", "compliance", "redteam", "ic"]) {
      expect(ownershipViolations(report1, as(id, setFit))).toEqual(["setFitRequirements: only intake may set the fit requirements"]);
    }
    expect(founderViolations(report1, as("intake", setFit, "founder"))).toEqual(["setFitRequirements: not permitted for founders"]);
    expect(systemViolations(as("intake", setFit, "system"))).toEqual(["setFitRequirements: only intake may set the fit requirements"]);
    expect(systemViolations(as("pipeline", [{ op: "setThesis", thesis: "A long enough thesis." }], "system"))).toEqual([]);
  });
  it("refuses a persona op it does not know", () => {
    expect(ownershipViolations(report1, as("intake", [{ op: "bogus" } as never]))).toEqual(["bogus: not permitted for personas"]);
  });
  it("caps the list at 10", () => {
    const ops = Array.from({ length: 20 }, () => ({ op: "adjustScore", dimension: "competition", delta: 0.1, evidence: "e" })) as ReportPatch["ops"];
    expect(ownershipViolations(report1, as("compliance", ops))).toHaveLength(10);
  });
  it("founders may not adjust scores", () => {
    const f = (ops: ReportPatch["ops"]) => founderViolations(report1, as("me", ops, "founder"));
    expect(f([{ op: "adjustScore", dimension: "regulatory", delta: 1, evidence: "e" }])).toHaveLength(1);
    expect(f([{ op: "setScore", dimension: "regulatory", score: 3 }])).toHaveLength(1);
    expect(f([{ op: "setScore", dimension: "regulatory", score: 3, manual: true }])).toEqual([]);
  });
  it("founders: allow-list, deny by default", () => {
    const f = (ops: ReportPatch["ops"], r: Report = report1) => founderViolations(r, as("me", ops, "founder"));
    expect(f([{ op: "setThesis", thesis: "A long enough thesis." }, { op: "setScenario", scenario: { market: "US", funding: "bootstrapped" } }])).toEqual([]);
    expect(f([{ op: "setAssumption", assumptionId: "A4", status: "pass" }])).toEqual([]);
    expect(f([{ op: "addSource", source: { id: 9, title: "t", publisher: "p", kind: "statute" } as never }])).toHaveLength(1);
    expect(f([finding("intel")])).toHaveLength(1);
    expect(f([finding("founder")])).toEqual([]);
    expect(f([finding("founder", "regulatory")])).toHaveLength(1);
    expect(f([{ op: "removeFinding", findingId: "finding:intel:0" }], withFindings)).toHaveLength(1);
    const mine: Report = { ...report1, findings: [{ id: "finding:founder:0", persona: "founder", text: "mine", grounding: { kind: "estimate", method: "m" } } as never] };
    expect(f([{ op: "removeFinding", findingId: "finding:founder:0" }], mine)).toEqual([]);
    expect(f([{ op: "bogus" } as never])).toHaveLength(1);
  });
});

describe("patch authorisation over HTTP", () => {
  let app: ReturnType<typeof createApp>;
  const json = { "content-type": "application/json" };
  const internal = { ...json, authorization: `Bearer ${TOKEN}` };
  const send = (path: string, body: unknown, headers: Record<string, string>) =>
    app.request(`/v1${path}`, { method: "POST", headers, body: JSON.stringify(body) });

  beforeEach(async () => {
    app = createApp({ repo: new InMemoryRepo(), engine: new WasmEngineClient(), internalToken: TOKEN, newId: () => "shiftplate" });
    await send("/ideas", { raw: "Hospital canteen surplus for night-shift staff" }, json);
    expect((await send("/reports/shiftplate/versions", report1, internal)).status).toBe(201);
  });

  // New reports use scoring model 2: a persona score needs a rationale and evidence ids (findings on that dimension).
  const adjust = (id: string, dim: string) =>
    as(id, [
      { op: "addFinding", finding: { id: `f-${id}-terms`, persona: id as never, dimension: dim, text: "Supplier terms drafted", grounding: { kind: "estimate", method: "Drafted terms reviewed against the donation act" } } },
      { op: "setScore", dimension: dim, score: 6, rationale: "Terms are drafted and liability sits with the operator.", evidenceIds: [`f-${id}-terms`] },
    ]);

  it("persona patch without the token is 403; with it, applied", async () => {
    expect((await send("/reports/shiftplate/patches", adjust("compliance", "regulatory"), json)).status).toBe(403);
    const ok = await send("/reports/shiftplate/patches", adjust("compliance", "regulatory"), internal);
    expect(ok.status).toBe(201);
    expect(((await ok.json()) as { changed: string[] }).changed).toEqual(["regulatory"]);
  });
  it("applies intake's fit requirements and refuses every other author", async () => {
    const lawful = (critical: boolean) => as("intake", [{ op: "setFitRequirements", requirements: [want("legal", critical), want("ops", false), want("ai", false)] }]);
    for (const [author, kind] of [["compliance", "persona"], ["intake", "system"], ["me", "founder"]] as const) {
      const res = await send("/reports/shiftplate/patches", as(author, lawful(true).ops, kind), internal);
      expect(res.status).toBe(403);
    }
    const soft = await send("/reports/shiftplate/patches", lawful(false), internal);
    expect(soft.status).toBe(422);
    expect(((await soft.json()) as { code: string }).code).toBe("bad_requirements");
    expect((await send("/reports/shiftplate/patches", lawful(true), internal)).status).toBe(201);
    const latest = (await (await app.request("/v1/reports/shiftplate/versions/latest", { headers: internal })).json()) as { report: Report };
    expect(latest.report.fitRequirements?.map((r) => r.capability)).toEqual(["legal", "ops", "ai"]);
  });
  const want = (capability: "legal" | "ops" | "ai", critical: boolean) => ({ capability, level: "strong" as const, critical, reason: "synthetic reason" });
  it("system patches need the token too", async () => {
    expect((await send("/reports/shiftplate/patches", as("pipeline", [{ op: "addSource", source: { ...report1.sources[0]!, id: 9 } }], "system"), json)).status).toBe(403);
  });
  const src = (extra: object = {}) => ({ id: 9, title: "Pilot data", publisher: "Example Org", kind: "research" as const, url: "https://example.org/a", quote: "a quote", ...extra });
  const cite = (...ids: [number, ...number[]]) => ({ op: "addFinding" as const, finding: { id: "finding:compliance:1", persona: "compliance" as const, text: "claim", grounding: { kind: "cited" as const, sourceIds: ids } } });
  it("persona addSource without fetch evidence is 422 naming the op, and cannot be cited", async () => {
    const res = await send("/reports/shiftplate/patches", as("compliance", [{ op: "addSource", source: src() }, cite(9)]), internal);
    expect(res.status).toBe(422);
    const body = (await res.json()) as { violations: string[] };
    expect(body.violations[0]).toContain("addSource 9");
    expect(body.violations.some((v) => v.includes("cites unknown source"))).toBe(true);
  });
  it("persona addSource with a cacheKey lands and can be cited", async () => {
    const res = await send("/reports/shiftplate/patches", as("compliance", [{ op: "addSource", source: src({ cacheKey: "sources/abc123.html" }) }, cite(9)]), internal);
    expect(res.status).toBe(201);
  });
  it("system addSource needs no cacheKey", async () => {
    expect((await send("/reports/shiftplate/patches", as("pipeline", [{ op: "addSource", source: src() }], "system"), internal)).status).toBe(201);
  });
  it("persona graph grounding needs well-formed node ids", async () => {
    const g = (...nodeIds: [string, ...string[]]) => ({ op: "addFinding" as const, finding: { id: "finding:compliance:2", persona: "compliance" as const, text: "claim", grounding: { kind: "graph" as const, nodeIds } } });
    const bad = await send("/reports/shiftplate/patches", as("compliance", [g("Not A Node!")]), internal);
    expect(bad.status).toBe(422);
    expect(((await bad.json()) as { violations: string[] }).violations[0]).toContain("malformed node id");
    expect((await send("/reports/shiftplate/patches", as("compliance", [g("skill_ops_2")]), internal)).status).toBe(201);
  });
  it("browsers cannot post whole versions", async () => {
    expect((await send("/reports/shiftplate/versions", { ...report1, version: 1 }, json)).status).toBe(403);
  });
  it("rejects a persona outside its dimensions with violations in the body", async () => {
    const res = await send("/reports/shiftplate/patches", as("compliance", [{ op: "setScore", dimension: "competition", score: 6 }]), internal);
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string; violations: string[] };
    expect(body.violations).toHaveLength(1);
    expect(body.error).toContain(body.violations[0]);
  });
  it("founder from a browser may edit assumptions but not scores", async () => {
    expect((await send("/reports/shiftplate/patches", as("me", [{ op: "adjustScore", dimension: "regulatory", delta: 1, evidence: "e" }], "founder"), json)).status).toBe(403);
    expect((await send("/reports/shiftplate/patches", as("me", [{ op: "setAssumption", assumptionId: "A4", status: "pass" }], "founder"), json)).status).toBe(201);
  });
  it("founder cannot add findings as a persona (403); unknown author.kind is 400", async () => {
    expect((await send("/reports/shiftplate/patches", as("me", [finding("intel")], "founder"), json)).status).toBe(403);
    expect((await send("/reports/shiftplate/patches", { ...as("me", [{ op: "setThesis", thesis: "A long enough thesis." }]), author: { kind: "wizard", id: "me" } }, json)).status).toBe(400);
  });
  it("400 with violations on malformed bodies, never 500", async () => {
    const bad = await send("/reports/shiftplate/patches", { ideaId: "shiftplate" }, json);
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { violations: string[] }).violations.length).toBeGreaterThan(0);
    const raw = (path: string, body: string, h: Record<string, string>) => app.request(`/v1${path}`, { method: "POST", headers: h, body });
    expect((await raw("/reports/shiftplate/patches", "{", json)).status).toBe(400);
    expect((await raw("/reports/shiftplate/patches", "null", json)).status).toBe(400);
    await send("/ideas", { id: "fresh-one", raw: "Another idea long enough" }, json);
    expect((await raw("/reports/fresh-one/versions", "{}", internal)).status).toBe(400);
    expect((await raw("/ideas", "[]", json)).status).toBe(400);
    expect((await send("/ideas", { raw: "x".repeat(4001) }, json)).status).toBe(400);
    expect((await send("/ideas", { raw: "valid enough idea text", id: "Bad Id" }, json)).status).toBe(400);
  });
  it("409 on duplicate idea, 422 body from the engine", async () => {
    const dup = await send("/ideas", { id: "shiftplate", raw: "Hospital canteen surplus for night-shift staff" }, json);
    expect(dup.status).toBe(409);
    expect(await dup.json()).toEqual({ error: "idea exists" });
    const bad = await send("/reports/shiftplate/patches", as("intake", [{ op: "setAssumption", assumptionId: "A9", status: "open" }]), internal);
    expect(bad.status).toBe(422);
    expect(((await bad.json()) as { error: string }).error).toContain("engine");
  });
  it("ignores x-mye-user from browsers, honours it for internal callers", async () => {
    const browser = await app.request("/v1/ideas/shiftplate", { headers: { "x-mye-user": "someone-else" } });
    expect(browser.status).toBe(200);
    const other = await app.request("/v1/ideas/shiftplate", { headers: { authorization: `Bearer ${TOKEN}`, "x-mye-user": "someone-else" } });
    expect(other.status).toBe(404);
  });
});
