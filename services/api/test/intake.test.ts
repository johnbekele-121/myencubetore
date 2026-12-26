import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IntakeQuestion, IntakeState, IntakeTurnRequest, IntakeTurnResponse } from "@mye/contracts";
import { createApp } from "../src/app.js";
import { MIGRATIONS, migrate } from "../src/db/migrations.js";
import { httpIdeaIntake, IdeaIntakeError, type IdeaIntake } from "../src/idea-intake.js";
import type { IntakeRecord } from "../src/types.js";
import { InMemoryRepo, type Repo } from "../src/repo.js";
import { SqliteRepo } from "../src/repo-sqlite.js";
import { createServer } from "../src/server.js";
import { fakeEngine, report1 } from "./fixtures.js";
import { READY_BRIEF, READY_RAW, READY_SCENARIO, seedReadyIdea } from "./ready-idea.js";

const TOKEN = "fake-token-0000000000000000000000000000";
const RAW = "Cargo-bike rental for city couriers";
const JSON_H = { "content-type": "application/json" };

const opt = (value: string, label = value) => ({ value, label });
const QS: Record<string, IntakeQuestion> = {
  q1: { id: "q1", field: "market", text: "Where do you launch first?", kind: "country", options: [opt("US", "United States"), opt("DE", "Germany")], allowOther: false },
  q2: { id: "q2", field: "funding", text: "How will you fund it?", kind: "single", options: [opt("bootstrapped"), opt("angel"), opt("vc"), opt("grant")], allowOther: false },
  q3: { id: "q3", field: "problem", text: "What problem do couriers have?", kind: "text", options: [], allowOther: true },
  q4: { id: "q4", field: "customer", text: "Who rents the bikes?", kind: "multi", options: [opt("couriers"), opt("shops"), opt("fleets")], allowOther: true },
};
const q = (id: string): IntakeQuestion => structuredClone(QS[id]!);

const ask = (ids: string[], extra: Partial<IntakeTurnResponse> = {}): IntakeTurnResponse => ({ status: "ask", questions: ids.map(q) as IntakeTurnResponse["questions"], brief: {}, scenario: {}, missing: ["market", "funding", "problem"], ...extra });
const ready = (): IntakeTurnResponse => ({ status: "ready", questions: [], brief: READY_BRIEF, scenario: READY_SCENARIO, missing: [], note: "Brief is complete." });

/** Scripted intake client: each call takes the next reply (an Error is thrown). */
function stub(...replies: (IntakeTurnResponse | Error)[]): IdeaIntake & { calls: IntakeTurnRequest[] } {
  const calls: IntakeTurnRequest[] = [];
  return {
    calls,
    async turn(req) {
      calls.push(structuredClone(req));
      const r = replies.shift() ?? new Error("script exhausted");
      if (r instanceof Error) throw r;
      return r;
    },
  };
}

const repos: [string, () => Repo][] = [["in-memory repo", () => new InMemoryRepo()], ["sqlite repo", () => new SqliteRepo(":memory:")]];

describe.each(repos)("guided intake routes (%s)", (_n, mkRepo) => {
  const make = async (intake?: IdeaIntake, repo: Repo = mkRepo()) => {
    const app = createApp({ repo, engine: fakeEngine, internalToken: TOKEN, newId: () => "cargobike", ...(intake ? { intake } : {}) });
    const send = (method: string, path: string, body?: unknown) =>
      app.request(`/v1${path}`, { method, headers: JSON_H, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
    expect((await send("POST", "/ideas", { raw: RAW })).status).toBe(201);
    return { app, repo, send, state: async () => (await (await send("GET", "/ideas/cargobike/intake")).json()) as IntakeState };
  };

  afterEach(() => vi.restoreAllMocks());

  it("GET returns status none for an idea that has not started, without a model call", async () => {
    const s = stub();
    const t = await make(s);
    const res = await t.send("GET", "/ideas/cargobike/intake");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ideaId: "cargobike", status: "none", brief: {}, scenario: {}, missing: [], exchanges: [], asked: 0, maxQuestions: 8 });
    expect(s.calls).toEqual([]);
    expect((await t.send("GET", "/ideas/nope-nope/intake")).status).toBe(404);
  });

  it("the first turn stores and returns the questions", async () => {
    const s = stub(ask(["q1", "q2", "q3"]));
    const t = await make(s);
    const res = await t.send("POST", "/ideas/cargobike/intake", {});
    expect(res.status).toBe(200);
    const st = (await res.json()) as IntakeState;
    expect(st).toMatchObject({ status: "ask", asked: 3, maxQuestions: 8 });
    expect(st.exchanges.map((e) => e.question.id)).toEqual(["q1", "q2", "q3"]);
    expect(s.calls).toEqual([{ raw: RAW, scenario: {}, brief: {}, exchanges: [], finish: false }]);
    expect(await t.state()).toEqual(st);
    const idea = (await (await t.send("GET", "/ideas/cargobike")).json()) as Record<string, unknown>;
    expect(idea).toMatchObject({ intakeStatus: "ask", brief: {}, scenario: {} });
    expect(JSON.stringify(idea)).not.toContain("exchanges");
    expect(JSON.stringify(await (await t.send("GET", "/ideas")).json())).not.toContain("exchanges");
  });

  it("an empty body is the same as {}", async () => {
    const s = stub(ask(["q1"]));
    const t = await make(s);
    expect((await t.send("POST", "/ideas/cargobike/intake", "")).status).toBe(200);
    expect(s.calls).toHaveLength(1);
  });

  it("answers move the intake on: pending questions are replaced and answered ones are sent in order", async () => {
    const s = stub(ask(["q1", "q2", "q3"]), ask(["q4"], { scenario: { market: "DE", funding: "angel" }, brief: { problem: "Bikes are costly to own." } }), ready());
    const t = await make(s);
    await t.send("POST", "/ideas/cargobike/intake", {});
    const res = await t.send("POST", "/ideas/cargobike/intake", { answers: [{ questionId: "q1", selected: ["DE"] }, { questionId: "q2", selected: ["angel"] }, { questionId: "q3", text: "Bikes are costly to own." }] });
    const st = (await res.json()) as IntakeState;
    expect(st.exchanges.map((e) => [e.question.id, e.answer !== undefined])).toEqual([["q1", true], ["q2", true], ["q3", true], ["q4", false]]);
    expect(st).toMatchObject({ status: "ask", asked: 4, scenario: { market: "DE", funding: "angel" }, brief: { problem: "Bikes are costly to own." } });
    expect(s.calls[1]!.exchanges.map((e) => e.question.id)).toEqual(["q1", "q2", "q3"]);
    expect(s.calls[1]!.exchanges[0]!.answer).toEqual({ questionId: "q1", selected: ["DE"] });
    const last = (await (await t.send("POST", "/ideas/cargobike/intake", { answers: [{ questionId: "q4", selected: ["couriers", "shops"], text: "also depots" }] })).json()) as IntakeState;
    expect(last).toMatchObject({ status: "ready", note: "Brief is complete.", brief: READY_BRIEF });
    expect(last.exchanges.every((e) => e.answer)).toBe(true);
    expect(((await (await t.send("GET", "/ideas/cargobike")).json()) as { intakeStatus: string }).intakeStatus).toBe("ready");
  });

  it("answering an answered question replaces the answer (an edit)", async () => {
    const s = stub(ask(["q1", "q2"]), ask(["q3"]), ask(["q3"]));
    const t = await make(s);
    await t.send("POST", "/ideas/cargobike/intake", {});
    await t.send("POST", "/ideas/cargobike/intake", { answers: [{ questionId: "q1", selected: ["US"] }, { questionId: "q2", selected: ["vc"] }] });
    const res = await t.send("POST", "/ideas/cargobike/intake", { answers: [{ questionId: "q2", selected: ["grant"] }] });
    expect(res.status).toBe(200);
    const sent = s.calls[2]!.exchanges;
    expect(sent.map((e) => e.answer)).toEqual([{ questionId: "q1", selected: ["US"] }, { questionId: "q2", selected: ["grant"] }]);
  });

  it.each([
    ["an unknown question", { questionId: "q9", selected: ["x"] }],
    ["two values for a single question", { questionId: "q2", selected: ["angel", "vc"] }],
    ["a value outside the options (single)", { questionId: "q2", selected: ["seed"] }],
    ["a value outside the options (multi)", { questionId: "q4", selected: ["couriers", "pirates"] }],
    ["free text where it is not allowed", { questionId: "q2", selected: ["vc"], text: "other" }],
    ["two countries", { questionId: "q1", selected: ["US", "DE"] }],
    ["a lower-case country", { questionId: "q1", selected: ["us"] }],
    ["a country with text", { questionId: "q1", selected: ["US"], text: "x" }],
    ["text only for a country", { questionId: "q1", text: "Germany" }],
    ["selected values for a text question", { questionId: "q3", selected: ["x"] }],
    ["an answer with neither selected nor text", { questionId: "q2" }],
    ["an extra property", { questionId: "q2", selected: ["vc"], extra: 1 }],
  ])("422 for %s, and the stored state is unchanged", async (_label, answer) => {
    const s = stub(ask(["q1", "q2", "q3", "q4"]));
    const t = await make(s);
    const before = await (await t.send("POST", "/ideas/cargobike/intake", {})).json();
    const res = await t.send("POST", "/ideas/cargobike/intake", { answers: [answer] });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: expect.any(String), violations: expect.any(Array) });
    expect(s.calls).toHaveLength(1);
    expect(await t.state()).toEqual(before);
  });

  it("accepts any ISO country code, free text beside options, and text answers", async () => {
    const s = stub(ask(["q1", "q3", "q4"]), ask(["q2"]));
    const t = await make(s);
    await t.send("POST", "/ideas/cargobike/intake", {});
    const res = await t.send("POST", "/ideas/cargobike/intake", { answers: [{ questionId: "q1", selected: ["NL"] }, { questionId: "q3", text: "Rent is high" }, { questionId: "q4", text: "Depots" }] });
    expect(res.status).toBe(200);
  });

  it("422 for schema violations of the request", async () => {
    const t = await make(stub());
    expect((await t.send("POST", "/ideas/cargobike/intake", { restart: "yes" })).status).toBe(422);
    expect((await t.send("POST", "/ideas/cargobike/intake", { nope: 1 })).status).toBe(422);
    expect((await t.send("POST", "/ideas/cargobike/intake", "[1")).status).toBe(400);
  });

  it("501 when the intake client is not configured", async () => {
    const t = await make();
    expect((await t.send("POST", "/ideas/cargobike/intake", {})).status).toBe(501);
    expect((await t.send("GET", "/ideas/cargobike/intake")).status).toBe(200);
  });

  it("keeps the answers and dirty on an upstream failure; the next empty POST re-runs the turn", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = stub(ask(["q1", "q2"]), new IdeaIntakeError(503, "no model provider available"), ask(["q3"]));
    const t = await make(s);
    await t.send("POST", "/ideas/cargobike/intake", {});
    const fail = await t.send("POST", "/ideas/cargobike/intake", { answers: [{ questionId: "q1", selected: ["US"] }] });
    expect(fail.status).toBe(503);
    expect(await fail.json()).toEqual({ error: "idea intake failed" });
    const kept = await t.state();
    expect(kept.exchanges[0]!.answer).toEqual({ questionId: "q1", selected: ["US"] });
    expect(kept.exchanges).toHaveLength(2);
    const retry = await t.send("POST", "/ideas/cargobike/intake", {});
    expect(retry.status).toBe(200);
    expect(s.calls).toHaveLength(3);
    expect(s.calls[2]!.exchanges.map((e) => e.question.id)).toEqual(["q1"]);
    // the dirty flag is cleared: a further empty POST does not call the model
    await t.send("POST", "/ideas/cargobike/intake", {});
    expect(s.calls).toHaveLength(3);
  });

  it("maps a non-client error to 502 and never logs the idea text", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const t = await make(stub(new Error(`boom ${RAW}`)));
    const res = await t.send("POST", "/ideas/cargobike/intake", {});
    expect(res.status).toBe(502);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(RAW);
    expect(await t.state()).toMatchObject({ status: "none", exchanges: [] });
  });

  it("502 when the turn is not usable (no question, or a repeated id)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const t1 = await make(stub(ask([])));
    expect((await t1.send("POST", "/ideas/cargobike/intake", {})).status).toBe(502);
    const t2 = await make(stub(ask(["q1"]), ask(["q1"])));
    await t2.send("POST", "/ideas/cargobike/intake", {});
    expect((await t2.send("POST", "/ideas/cargobike/intake", { answers: [{ questionId: "q1", selected: ["US"] }] })).status).toBe(502);
  });

  it("an unfinished intake resumes without a model call", async () => {
    const s = stub(ask(["q1", "q2"]));
    const t = await make(s);
    const first = await (await t.send("POST", "/ideas/cargobike/intake", {})).json();
    const again = await t.send("POST", "/ideas/cargobike/intake", {});
    expect(await again.json()).toEqual(first);
    expect(s.calls).toHaveLength(1);
  });

  it("passes finish through and clears everything on restart", async () => {
    const s = stub(ask(["q1", "q2"]), ready(), ask(["q1"]));
    const t = await make(s);
    await t.send("POST", "/ideas/cargobike/intake", {});
    const fin = await t.send("POST", "/ideas/cargobike/intake", { finish: true });
    expect(((await fin.json()) as IntakeState).status).toBe("ready");
    expect(s.calls[1]).toMatchObject({ finish: true });
    const re = (await (await t.send("POST", "/ideas/cargobike/intake", { restart: true })).json()) as IntakeState;
    expect(s.calls[2]).toEqual({ raw: RAW, scenario: {}, brief: {}, exchanges: [], finish: false });
    expect(re).toMatchObject({ status: "ask", brief: {}, scenario: {}, asked: 1 });
    expect(re.note).toBeUndefined();
  });

  it("409 while a turn is running for the idea", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow: IdeaIntake = { turn: async () => (await gate, ask(["q1"])) };
    const t = await make(slow);
    const first = t.send("POST", "/ideas/cargobike/intake", {});
    await new Promise((r) => setTimeout(r, 10));
    const second = await t.send("POST", "/ideas/cargobike/intake", {});
    expect(second.status).toBe(409);
    release();
    expect((await first).status).toBe(200);
    expect((await t.send("POST", "/ideas/cargobike/intake", {})).status).toBe(200);
  });

  it("prefills the scenario from the current report when the intake starts", async () => {
    const s = stub(ask(["q3"]));
    const repo = mkRepo();
    const t = await make(s, repo);
    const idea = (await repo.getIdea("local", "cargobike"))!;
    await repo.createIdea({ ...idea, id: "withreport", raw: RAW });
    await repo.appendVersion("local", "withreport", { report: { ...report1, ideaId: "withreport" }, summary: { version: 1, author: "system:pipeline", reason: "x", overall: 6, createdAt: report1.createdAt } });
    const res = await t.send("POST", "/ideas/withreport/intake", {});
    expect(res.status).toBe(200);
    expect(s.calls[0]!.scenario).toEqual({ market: "US", funding: "bootstrapped" });
    expect(((await res.json()) as IntakeState).scenario).toMatchObject({ market: "US", funding: "bootstrapped" });
  });

  it("stores and returns the hard-limit reply (unclear, no questions) with its note", async () => {
    const note = "That is a lot of questions; please start over with a clearer idea.";
    const s = stub(ask(["q1"]), { status: "unclear", questions: [], brief: {}, scenario: {}, missing: ["problem"], note });
    const t = await make(s);
    await t.send("POST", "/ideas/cargobike/intake", {});
    const res = await t.send("POST", "/ideas/cargobike/intake", { answers: [{ questionId: "q1", selected: ["US"] }] });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "unclear", note, asked: 1 });
    expect(await t.state()).toMatchObject({ status: "unclear", note });
    await t.send("POST", "/ideas/cargobike/intake", {});
    expect(s.calls).toHaveLength(2); // not dirty: resume does not call the model
  });

  it("a scenario patch rewrites the latest answered exchange of that field; the next turn carries the new value", async () => {
    const s = stub(ask(["q1", "q2"]), ask(["q3"]), ask(["q3"]));
    const t = await make(s);
    await t.send("POST", "/ideas/cargobike/intake", {});
    await t.send("POST", "/ideas/cargobike/intake", { answers: [{ questionId: "q1", selected: ["US"] }, { questionId: "q2", selected: ["vc"] }] });
    await t.send("PATCH", "/ideas/cargobike", { scenario: { market: "DE", funding: "grant" } });
    const st = await t.state();
    expect(st.exchanges.filter((e) => e.answer).map((e) => e.answer)).toEqual([{ questionId: "q1", selected: ["DE"] }, { questionId: "q2", selected: ["grant"] }]);
    await t.send("POST", "/ideas/cargobike/intake", { answers: [{ questionId: "q3", text: "Rent is high" }] });
    expect(s.calls[2]!.exchanges.slice(0, 2).map((e) => e.answer)).toEqual([{ questionId: "q1", selected: ["DE"] }, { questionId: "q2", selected: ["grant"] }]);
    expect(s.calls[2]!.scenario).toMatchObject({ market: "DE", funding: "grant" });
  });

  it("409 for a scenario patch while an intake turn is running", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const t = await make({ turn: async () => (await gate, ask(["q1"])) });
    const first = t.send("POST", "/ideas/cargobike/intake", {});
    await new Promise((r) => setTimeout(r, 10));
    expect((await t.send("PATCH", "/ideas/cargobike", { scenario: { market: "DE" } })).status).toBe(409);
    expect((await t.send("PATCH", "/ideas/cargobike", { title: "Cargo bikes" })).status).toBe(200);
    release();
    await first;
    expect((await t.send("PATCH", "/ideas/cargobike", { scenario: { market: "DE" } })).status).toBe(200);
  });

  describe("PATCH /ideas/:id with a scenario", () => {
    it("merges values, drops pending market/funding questions that are now set and marks the intake dirty", async () => {
      const s = stub(ask(["q1", "q2"]), ask(["q3"], { scenario: { market: "DE" } }));
      const t = await make(s);
      await t.send("POST", "/ideas/cargobike/intake", {});
      const res = await t.send("PATCH", "/ideas/cargobike", { scenario: { market: "DE" } });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ scenario: { market: "DE" } });
      expect((await t.state()).exchanges.map((e) => e.question.id)).toEqual(["q2"]);
      await t.send("PATCH", "/ideas/cargobike", { scenario: { funding: "grant" } });
      const st = await t.state();
      expect(st.scenario).toEqual({ market: "DE", funding: "grant" });
      expect(st.exchanges).toEqual([]);
      expect(s.calls).toHaveLength(1);
      // no pending question is left: the next empty POST runs a turn
      const next = (await (await t.send("POST", "/ideas/cargobike/intake", {})).json()) as IntakeState;
      expect(s.calls).toHaveLength(2);
      expect(s.calls[1]!.scenario).toEqual({ market: "DE", funding: "grant" });
      expect(next.exchanges.map((e) => e.question.id)).toEqual(["q3"]);
    });

    it("keeps pending questions of other fields and does not mark dirty", async () => {
      const s = stub(ask(["q1", "q3"]));
      const t = await make(s);
      await t.send("POST", "/ideas/cargobike/intake", {});
      await t.send("PATCH", "/ideas/cargobike", { scenario: { market: "US" } });
      expect((await t.state()).exchanges.map((e) => e.question.id)).toEqual(["q3"]);
      await t.send("POST", "/ideas/cargobike/intake", {});
      expect(s.calls).toHaveLength(1);
    });

    it("leaves a ready intake alone and ignores a patch for an idea with no intake", async () => {
      const t = await make(stub());
      expect((await t.send("PATCH", "/ideas/cargobike", { scenario: { funding: "vc" } })).status).toBe(200);
      expect(await t.state()).toMatchObject({ status: "none", scenario: { funding: "vc" } });
      expect((await t.send("PATCH", "/ideas/cargobike", { scenario: { market: "usa" } })).status).toBe(422);
      expect((await t.send("PATCH", "/ideas/nope-nope", { scenario: { market: "US" } })).status).toBe(404);
    });
  });

  describe("POST /ideas with copyOf", () => {
    it("copies text, digest, brief, scenario and intake into a new idea without calling the digester", async () => {
      const digest = vi.fn();
      const s = stub(ask(["q1", "q2"]), ask(["q3"]));
      const repo = mkRepo();
      const app = createApp({ repo, engine: fakeEngine, internalToken: TOKEN, intake: s, digester: { digest }, newId: () => "cargobike" });
      const send = (method: string, path: string, body?: unknown) => app.request(`/v1${path}`, { method, headers: JSON_H, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      await send("POST", "/ideas", { raw: RAW });
      await repo.updateIdea("local", "cargobike", { title: "Cargo-bike rental", summary: "Rent cargo bikes to city couriers." });
      await send("POST", "/ideas/cargobike/intake", {});
      await send("POST", "/ideas/cargobike/intake", { answers: [{ questionId: "q1", selected: ["DE"] }] });
      digest.mockClear();
      const res = await send("POST", "/ideas", { copyOf: "cargobike", id: "cargobike-copy" });
      expect(res.status).toBe(201);
      expect(digest).not.toHaveBeenCalled();
      const copy = (await res.json()) as Record<string, unknown>;
      expect(copy).toMatchObject({ id: "cargobike-copy", raw: RAW, title: "Cargo-bike rental", intakeStatus: "ask", currentVersion: 0, stage: "dd" });
      const a = (await (await send("GET", "/ideas/cargobike/intake")).json()) as IntakeState;
      const b = (await (await send("GET", "/ideas/cargobike-copy/intake")).json()) as IntakeState;
      expect({ ...b, ideaId: "x" }).toEqual({ ...a, ideaId: "x" });
      expect(b.exchanges.length).toBeGreaterThan(0);
    });

    it("404 for an unknown source, 400 for raw together with copyOf", async () => {
      const t = await make(stub());
      expect((await t.send("POST", "/ideas", { copyOf: "missing-idea", id: "other-one" })).status).toBe(404);
      expect((await t.send("POST", "/ideas", { copyOf: "cargobike", raw: RAW })).status).toBe(400);
      expect((await t.send("POST", "/ideas", { id: "other-one" })).status).toBe(400);
      expect((await t.send("POST", "/ideas", { raw: RAW, extra: true })).status).toBe(400);
    });
  });
});

describe("intake storage", () => {
  it("migration 7 applies on a fresh database and on one at version 6", () => {
    const cols = (db: Database.Database) => (db.prepare("PRAGMA table_info(ideas)").all() as { name: string }[]).map((c) => c.name);
    const fresh = new Database(":memory:");
    migrate(fresh);
    expect(cols(fresh)).toEqual(expect.arrayContaining(["intake_status", "brief_json", "scenario_json", "intake_json"]));
    const old = new Database(":memory:");
    migrate(old, MIGRATIONS.slice(0, 6));
    old.prepare("INSERT INTO ideas (user_id, id, raw, stage, current_version, created_at) VALUES ('local', 'old-idea', 'an old idea text', 'dd', 0, 'x')").run();
    expect(cols(old)).not.toContain("intake_status");
    migrate(old);
    expect(cols(old)).toEqual(expect.arrayContaining(["intake_status", "brief_json", "scenario_json", "intake_json"]));
    expect(old.prepare("SELECT id, intake_status FROM ideas").all()).toEqual([{ id: "old-idea", intake_status: null }]);
    expect(MIGRATIONS).toHaveLength(8); // 8 adds questions.dimension_key
  });

  it.each(repos)("round-trips the intake fields (%s)", async (_n, mkRepo) => {
    const repo = mkRepo();
    const base = { id: "rt-idea", userId: "local", raw: RAW, stage: "dd" as const, currentVersion: 0, createdAt: "2026-12-22T00:00:00.000Z" };
    await repo.createIdea(base);
    expect(await repo.getIdea("local", "rt-idea")).toEqual(base);
    expect(await repo.getIntake("local", "rt-idea")).toBeNull();
    const record: IntakeRecord = { exchanges: [{ question: q("q1"), answer: { questionId: "q1", selected: ["US"] } }, { question: q("q3") }], note: "note", dirty: true };
    expect(await repo.saveIntake("local", "rt-idea", { status: "ask", brief: { problem: "p" }, scenario: { market: "US" }, record })).toBe(true);
    expect(await repo.getIdea("local", "rt-idea")).toEqual({ ...base, intakeStatus: "ask", brief: { problem: "p" }, scenario: { market: "US" } });
    expect(await repo.getIntake("local", "rt-idea")).toEqual(record);
    expect((await repo.updateIdea("local", "rt-idea", { scenario: { funding: "vc" } }))?.scenario).toEqual({ market: "US", funding: "vc" });
    expect((await repo.listIdeas("local"))[0]).toMatchObject({ intakeStatus: "ask" });
    expect(await repo.saveIntake("local", "rt-idea", { status: null, brief: null, scenario: null, record: null })).toBe(true);
    expect(await repo.getIdea("local", "rt-idea")).toEqual(base);
    expect(await repo.getIntake("local", "rt-idea")).toBeNull();
    expect(await repo.saveIntake("local", "missing", { status: null, brief: null, scenario: null, record: null })).toBe(false);
    expect(await repo.updateIdea("local", "missing", { scenario: { market: "US" } })).toBeNull();
    expect(await repo.getIntake("someone", "rt-idea")).toBeNull();
  });
});

describe("POST /v1/runs with a stored brief", () => {
  const H = { host: "127.0.0.1:4500", "content-type": "application/json" };
  const setup = (reply: () => Response = () => new Response(JSON.stringify({ runId: "run-1" }), { status: 202, headers: JSON_H })) => {
    const repo = new SqliteRepo(":memory:");
    const sent: { url: string; body: unknown }[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => (sent.push({ url, body: JSON.parse(String(init.body)) }), reply())) as unknown as typeof fetch;
    const { app, relay } = createServer({ repo, engine: fakeEngine, internalToken: TOKEN, fetch: fetchFn, port: 4500, webDist: "/nonexistent-dir-xyz" });
    const start = (body: unknown) => app.request("/v1/runs", { method: "POST", headers: H, body: JSON.stringify(body) });
    return { repo, sent, start, close: () => (relay.close(), repo.close()) };
  };
  let closer: (() => void) | undefined;
  afterEach(() => closer?.());

  it("404 for an unknown idea; Python is not called", async () => {
    const t = setup();
    closer = t.close;
    expect((await t.start({ ideaId: "missing-idea" })).status).toBe(404);
    expect(t.sent).toEqual([]);
  });

  it("409 brief_incomplete when the intake is not ready, or fields are missing", async () => {
    const t = setup();
    closer = t.close;
    const base = { userId: "local", raw: READY_RAW, stage: "dd" as const, currentVersion: 0, createdAt: "2026-12-22T00:00:00.000Z" };
    await t.repo.createIdea({ ...base, id: "no-intake" });
    await t.repo.createIdea({ ...base, id: "still-asking", intakeStatus: "ask", brief: READY_BRIEF, scenario: READY_SCENARIO });
    await t.repo.createIdea({ ...base, id: "no-payer", intakeStatus: "ready", brief: { problem: "p", customer: "c" }, scenario: READY_SCENARIO });
    await t.repo.createIdea({ ...base, id: "no-funding", intakeStatus: "ready", brief: READY_BRIEF, scenario: { market: "US" } });
    for (const id of ["no-intake", "still-asking", "no-payer", "no-funding"]) {
      const res = await t.start({ ideaId: id });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: "brief_incomplete" });
    }
    expect(((await (await t.start({ ideaId: "no-payer" })).json()) as { missing: string[] }).missing).toEqual(["payer"]);
    expect(t.sent).toEqual([]);
  });

  it("422 for an extra property or a bad persona list", async () => {
    const t = setup();
    closer = t.close;
    await seedReadyIdea(t.repo, "ready-idea");
    expect((await t.start({ ideaId: "ready-idea", raw: "from the client" })).status).toBe(422);
    expect((await t.start({ ideaId: "ready-idea", scenario: { market: "US", funding: "vc" } })).status).toBe(422);
    expect((await t.start({ ideaId: "ready-idea", personas: [] })).status).toBe(422);
    expect((await t.start({})).status).toBe(422);
    expect(t.sent).toEqual([]);
  });

  it("forwards raw, scenario and brief from the store, plus the personas", async () => {
    const t = setup();
    closer = t.close;
    await seedReadyIdea(t.repo, "ready-idea");
    const res = await t.start({ ideaId: "ready-idea", personas: ["intake", "market"] });
    expect(res.status).toBe(202);
    expect(t.sent).toEqual([{ url: "http://127.0.0.1:4600/v1/runs", body: { ideaId: "ready-idea", raw: READY_RAW, scenario: READY_SCENARIO, brief: READY_BRIEF, personas: ["intake", "market"] } }]);
    expect(t.repo.getRun("run-1")).toMatchObject({ ideaId: "ready-idea", state: "queued" });
    await t.start({ ideaId: "ready-idea" });
    expect(t.sent[1]!.body).not.toHaveProperty("personas");
  });
});

describe("httpIdeaIntake", () => {
  const REQ: IntakeTurnRequest = { raw: RAW, scenario: {}, brief: {}, exchanges: [] };
  const reply = (status: number, body: unknown) => (async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status })) as unknown as typeof fetch;
  const client = (fetch: typeof globalThis.fetch, extra: { timeoutMs?: number } = {}) => httpIdeaIntake({ agentsUrl: "http://127.0.0.1:4600/", internalToken: TOKEN, fetch, ...extra });
  const status = async (p: Promise<unknown>) => ((await p.catch((e: unknown) => e)) as IdeaIntakeError).status;

  afterEach(() => vi.restoreAllMocks());

  it("posts the request with the bearer token and validates the reply", async () => {
    const seen: { url: string; auth: string | null; body: unknown }[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => (seen.push({ url, auth: new Headers(init.headers).get("authorization"), body: JSON.parse(String(init.body)) }), new Response(JSON.stringify(ask(["q1"])), { status: 200 }))) as unknown as typeof fetch;
    const out = await client(fetchFn).turn(REQ);
    expect(out.questions[0]!.id).toBe("q1");
    expect(seen).toEqual([{ url: "http://127.0.0.1:4600/internal/ideas/intake", auth: `Bearer ${TOKEN}`, body: REQ }]);
  });

  it.each([[429, 429], [503, 503], [504, 504], [500, 502], [400, 502], [404, 502]])("maps upstream %i to %i without upstream text", async (up, out) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const err = await client(reply(up, { detail: `secret ${RAW}` })).turn(REQ).catch((e: unknown) => e);
    expect((err as IdeaIntakeError).status).toBe(out);
    expect((err as Error).message).not.toContain(RAW);
  });

  it("502 for an invalid or non-JSON body, an unreachable server", async () => {
    expect(await status(client(reply(200, { status: "ask" })).turn(REQ))).toBe(502);
    expect(await status(client(reply(200, "not json")).turn(REQ))).toBe(502);
    expect(await status(client((async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch).turn(REQ))).toBe(502);
  });

  it("504 on timeout", async () => {
    const hang = ((_u: string, init: RequestInit) => new Promise((_r, rej) => init.signal!.addEventListener("abort", () => rej(init.signal!.reason)))) as unknown as typeof fetch;
    expect(await status(client(hang, { timeoutMs: 20 }).turn(REQ))).toBe(504);
  });

  it("works without a token", async () => {
    let auth: string | null = "unset";
    const fetchFn = (async (_u: string, init: RequestInit) => ((auth = new Headers(init.headers).get("authorization")), new Response(JSON.stringify(ready()), { status: 200 }))) as unknown as typeof fetch;
    await httpIdeaIntake({ agentsUrl: "http://127.0.0.1:4600", internalToken: undefined, fetch: fetchFn }).turn(REQ);
    expect(auth).toBeNull();
  });
});

describe("edit on a ready idea", () => {
  const H = { host: "127.0.0.1:4500", "content-type": "application/json" };
  afterEach(() => vi.restoreAllMocks());

  it("a failed turn leaves status ask and dirty; runs are refused until a turn completes", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const repo = new SqliteRepo(":memory:");
    const s = stub(new IdeaIntakeError(503, "no model provider available"), ready());
    const fetchFn = (async () => new Response(JSON.stringify({ runId: "run-1" }), { status: 202, headers: JSON_H })) as unknown as typeof fetch;
    const { app, relay } = createServer({ repo, engine: fakeEngine, internalToken: TOKEN, fetch: fetchFn, port: 4500, webDist: "/nonexistent-dir-xyz", api: { intake: s } });
    try {
      const send = (method: string, path: string, body?: unknown) => app.request(path, { method, headers: H, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      await repo.createIdea(
        { id: "ready-idea", userId: "local", raw: READY_RAW, stage: "dd", currentVersion: 0, createdAt: "2026-12-22T00:00:00.000Z", intakeStatus: "ready", brief: READY_BRIEF, scenario: READY_SCENARIO },
        { exchanges: [{ question: q("q3"), answer: { questionId: "q3", text: "old answer" } }] },
      );
      expect((await send("POST", "/v1/runs", { ideaId: "ready-idea" })).status).toBe(202);
      const edit = await send("POST", "/v1/ideas/ready-idea/intake", { answers: [{ questionId: "q3", text: "new answer" }] });
      expect(edit.status).toBe(503);
      expect((await repo.getIdea("local", "ready-idea"))?.intakeStatus).toBe("ask");
      expect((await repo.getIntake("local", "ready-idea"))?.dirty).toBe(true);
      const blocked = await send("POST", "/v1/runs", { ideaId: "ready-idea" });
      expect(blocked.status).toBe(409);
      expect(await blocked.json()).toMatchObject({ error: "brief_incomplete" });
      const again = await send("POST", "/v1/ideas/ready-idea/intake", {});
      expect(((await again.json()) as IntakeState).status).toBe("ready");
      expect((await send("POST", "/v1/runs", { ideaId: "ready-idea" })).status).toBe(202);
    } finally {
      relay.close();
      repo.close();
    }
  });

  it("a dirty record blocks a run even when the status is still ready", async () => {
    const repo = new SqliteRepo(":memory:");
    const { app, relay } = createServer({ repo, engine: fakeEngine, internalToken: TOKEN, port: 4500, webDist: "/nonexistent-dir-xyz" });
    try {
      await seedReadyIdea(repo, "ready-idea");
      await repo.saveIntake("local", "ready-idea", { status: "ready", brief: READY_BRIEF, scenario: READY_SCENARIO, record: { exchanges: [], dirty: true } });
      expect((await app.request("/v1/runs", { method: "POST", headers: H, body: JSON.stringify({ ideaId: "ready-idea" }) })).status).toBe(409);
    } finally {
      relay.close();
      repo.close();
    }
  });
});

describe("corrupt intake columns", () => {
  it("are treated as absent, logging only the column name", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const repo = new SqliteRepo(":memory:");
    await seedReadyIdea(repo, "broken-idea");
    repo.db.prepare("UPDATE ideas SET brief_json = ?, scenario_json = ?, intake_json = ?").run("{not json SECRET-TEXT", "[oops", "nope");
    const idea = await repo.getIdea("local", "broken-idea");
    expect(idea).toMatchObject({ id: "broken-idea", intakeStatus: "ready" });
    expect(idea).not.toHaveProperty("brief");
    expect(idea).not.toHaveProperty("scenario");
    expect(await repo.listIdeas("local")).toHaveLength(1);
    expect(await repo.getIntake("local", "broken-idea")).toBeNull();
    expect((await repo.updateIdea("local", "broken-idea", { scenario: { market: "DE" } }))?.scenario).toEqual({ market: "DE" });
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain("brief_json");
    expect(logged).toContain("intake_json");
    expect(logged).not.toContain("SECRET-TEXT");
    repo.close();
    warn.mockRestore();
  });
});
