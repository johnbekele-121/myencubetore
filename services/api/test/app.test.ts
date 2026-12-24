import { beforeEach, describe, expect, it } from "vitest";
import type { Publisher } from "@mye/events";
import type { Report, RunEvent } from "@mye/contracts";
import { createApp } from "../src/app.js";
import { InMemoryRepo } from "../src/repo.js";
import { fakeEngine, patch, report1 } from "./fixtures.js";

const TOKEN = "fake-token-0000000000000000000000000000";
const H = { authorization: `Bearer ${TOKEN}`, "x-mye-user": "u1", "content-type": "application/json" };
let app: ReturnType<typeof createApp>;
let published: RunEvent[];

const intake = (ops: Parameters<typeof patch>[0]) => ({ ...patch(ops), author: { kind: "persona" as const, id: "intake", runId: "run-1" } });
const call = (path: string, init: RequestInit = {}) => app.request(`/v1${path}`, { headers: H, ...init });
const post = (path: string, body: unknown) => call(path, { method: "POST", body: JSON.stringify(body) });

beforeEach(async () => {
  published = [];
  const events: Publisher = { publish: async (_r, evs) => void published.push(...evs) };
  app = createApp({ repo: new InMemoryRepo(), engine: fakeEngine, events, internalToken: TOKEN, newId: () => "shiftplate" });
  await post("/ideas", { raw: "Hospital canteen surplus for night-shift staff" });
  await post("/reports/shiftplate/versions", report1);
});

describe("api", () => {
  it("rejects unauthenticated calls", async () => {
    const closed = createApp({ repo: new InMemoryRepo(), engine: fakeEngine, userOf: () => null });
    expect((await closed.request("/v1/ideas")).status).toBe(401);
  });

  it("applies a grounded patch, appends a version and emits an event", async () => {
    const res = await post("/reports/shiftplate/patches", patch([{ op: "adjustScore", dimension: "regulatory", delta: 0.5, evidence: "Supplier terms drafted" }]));
    expect(res.status).toBe(201);
    const body = (await res.json()) as { version: number; changed: string[] };
    expect(body).toMatchObject({ version: 2, changed: ["regulatory"] });
    const latest = (await (await call("/reports/shiftplate/versions/latest")).json()) as { report: { version: number } };
    expect(latest.report.version).toBe(2);
    expect(published[0]?.type).toBe("report.version.created");
  });

  it("rejects stale base versions with 409", async () => {
    const res = await post("/reports/shiftplate/patches", patch([{ op: "setAssumption", assumptionId: "A4", status: "pass" }], 7));
    expect(res.status).toBe(409);
  });

  it("rejects findings that cite unknown sources with 422", async () => {
    const res = await post(
      "/reports/shiftplate/patches",
      patch([{ op: "addFinding", finding: { id: "finding:compliance:0", persona: "compliance", text: "x claim", grounding: { kind: "cited", sourceIds: [99] } } }]),
    );
    expect(res.status).toBe(422);
  });

  it("applies setThesis and creates assumptions, creating version N+1", async () => {
    const res = await post(
      "/reports/shiftplate/patches",
      intake([
        { op: "setThesis", thesis: "Night-shift staff buy discounted surplus meals." },
        { op: "setAssumption", assumptionId: "A5", status: "open", text: "Staff will pay for surplus meals" },
        { op: "setAssumption", assumptionId: "A6", status: "open", text: "Canteens can pack within 15 minutes" },
      ]),
    );
    expect(res.status).toBe(201);
    expect(((await res.json()) as { version: number }).version).toBe(2);
    const latest = (await (await call("/reports/shiftplate/versions/latest")).json()) as { report: Report };
    expect(latest.report.version).toBe(2);
    expect(latest.report.thesis).toBe("Night-shift staff buy discounted surplus meals.");
    expect(latest.report.assumptions.map((a) => a.id)).toEqual(["A4", "A5", "A6"]);
    expect(latest.report.assumptions[1]?.text).toBe("Staff will pay for surplus meals");
  });

  it("keeps assumption text when only the status is updated", async () => {
    const res = await post("/reports/shiftplate/patches", patch([{ op: "setAssumption", assumptionId: "A4", status: "pass" }]));
    expect(res.status).toBe(201);
    const latest = (await (await call("/reports/shiftplate/versions/latest")).json()) as { report: Report };
    expect(latest.report.assumptions[0]).toMatchObject({ id: "A4", status: "pass", text: "Liability can sit with the food business operator" });
  });

  it("rejects creating an assumption without text", async () => {
    const res = await post("/reports/shiftplate/patches", patch([{ op: "setAssumption", assumptionId: "A9", status: "open" }]));
    expect(res.status).toBe(422);
    expect(((await (await call("/reports/shiftplate/versions")).json()) as unknown[]).length).toBe(1);
  });

  it("rejects too-short thesis and assumption text with 400", async () => {
    expect((await post("/reports/shiftplate/patches", patch([{ op: "setThesis", thesis: "short" }]))).status).toBe(400);
    expect((await post("/reports/shiftplate/patches", patch([{ op: "setAssumption", assumptionId: "A4", status: "open", text: "no" }]))).status).toBe(400);
  });

  it("version 1 from the pipeline starts every dimension unassessed", async () => {
    const latest = (await (await call("/reports/shiftplate/versions/latest")).json()) as { report: Report };
    expect(latest.report.dimensions.length).toBeGreaterThan(0);
    expect(latest.report.dimensions.every((d) => d.assessed === false)).toBe(true);
  });

  it("refuses the prototype stage while the report is incomplete, with the counts", async () => {
    const res = await post("/ideas/shiftplate/stage", { to: "prototype" });
    expect(res.status).toBe(409);
    const b = (await res.json()) as { reason: string; error: string; verdict: string; assessed: number; total: number };
    expect(b).toMatchObject({ reason: "incomplete", verdict: "incomplete", assessed: 0, total: 2 });
    expect(b.error).toBe("Report incomplete: 0 of 2 dimensions assessed. Re-run due diligence.");
  });

  it("a persona score patch marks the dimension assessed", async () => {
    await post("/reports/shiftplate/patches", patch([{ op: "adjustScore", dimension: "regulatory", delta: 0.5, evidence: "Supplier terms drafted" }]));
    const latest = (await (await call("/reports/shiftplate/versions/latest")).json()) as { report: Report };
    expect(latest.report.dimensions.map((d) => d.assessed)).toEqual([false, true]);
  });

  it("answers 501 until the evaluator is wired", async () => {
    expect((await post("/ideas/shiftplate/answers", { questionId: "q4", answer: "..." })).status).toBe(501);
  });
});
