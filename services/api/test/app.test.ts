import { beforeEach, describe, expect, it } from "vitest";
import type { Publisher } from "@mye/events";
import type { RunEvent } from "@mye/contracts";
import { createApp } from "../src/app.js";
import { InMemoryRepo } from "../src/repo.js";
import { fakeEngine, patch, report1 } from "./fixtures.js";

const H = { "x-mye-user": "u1", "content-type": "application/json" };
let app: ReturnType<typeof createApp>;
let published: RunEvent[];

const call = (path: string, init: RequestInit = {}) => app.request(`/v1${path}`, { headers: H, ...init });
const post = (path: string, body: unknown) => call(path, { method: "POST", body: JSON.stringify(body) });

beforeEach(async () => {
  published = [];
  const events: Publisher = { publish: async (_r, evs) => void published.push(...evs) };
  app = createApp({ repo: new InMemoryRepo(), engine: fakeEngine, events, newId: () => "shiftplate" });
  await post("/ideas", { raw: "Hospital canteen surplus for night-shift staff" });
  await post("/reports/shiftplate/versions", report1);
});

describe("api", () => {
  it("rejects unauthenticated calls", async () => {
    expect((await app.request("/v1/ideas")).status).toBe(401);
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

  it("blocks the prototype stage below the gate", async () => {
    const res = await post("/ideas/shiftplate/stage", { to: "prototype" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { reason: string }).reason).toBe("below gate");
  });

  it("answers 501 until the evaluator is wired", async () => {
    expect((await post("/ideas/shiftplate/answers", { questionId: "q4", text: "..." })).status).toBe(501);
  });
});
