import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import { schemas } from "../src/schemas.js";

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
for (const s of Object.values(schemas)) ajv.addSchema(s);
const valid = (ref: string, v: unknown) => ajv.getSchema(ref)!(v);
const BASE = "https://myencubetore.dev/schemas";

const req = { capability: "legal", level: "strong", critical: true, reason: "Contracts with sites" };
const report = {
  ideaId: "cargo-bike-rental", version: 1, scenario: { market: "NL", funding: "vc" },
  thesis: "Rent cargo bikes to families.", dimensions: [], findings: [], assumptions: [], sources: [],
  createdAt: "2026-12-22T10:00:00Z",
};
const patch = (requirements: unknown) => ({
  ideaId: "cargo-bike-rental", baseVersion: 1, author: { kind: "persona", id: "intake" }, reason: "List the needs",
  ops: [{ op: "setFitRequirements", requirements }],
});

describe("fit requirements", () => {
  it("is optional on a report and accepted with 3 to 12 items", () => {
    const ok = (extra: object) => valid(`${BASE}/report.schema.json`, { ...report, ...extra });
    expect(ok({})).toBe(true);
    expect(ok({ fitRequirements: Array(3).fill(req) })).toBe(true);
    expect(ok({ fitRequirements: Array(12).fill(req) })).toBe(true);
    expect(ok({ fitRequirements: Array(2).fill(req) })).toBe(false);
    expect(ok({ fitRequirements: Array(13).fill(req) })).toBe(false);
  });
  it.each([
    ["unknown capability", { capability: "telepathy" }],
    ["unknown level", { level: "idea" }],
    ["short reason", { reason: "ab" }],
    ["long reason", { reason: "x".repeat(201) }],
    ["extra property", { note: "x" }],
  ])("rejects an item with %s", (_n, over) => {
    expect(valid(`${BASE}/patch.schema.json`, patch([{ ...req, ...over }, req, req]))).toBe(false);
  });
  it("accepts the patch op", () => {
    expect(valid(`${BASE}/patch.schema.json`, patch([req, req, req]))).toBe(true);
    expect(valid(`${BASE}/patch.schema.json`, patch([req, req]))).toBe(false);
  });
  it("describes the optional engine input", () => {
    const input = { graph: {}, idea: "x", scenario: report.scenario };
    const ref = `${BASE}/engine.schema.json#/$defs/CoverageInput`;
    expect(valid(ref, input)).toBe(true);
    expect(valid(ref, { ...input, requirements: [req, req, req] })).toBe(true);
    expect(valid(ref, { ...input, requirements: [req] })).toBe(false);
  });
  it("lists exactly the ontology's capability ids", () => {
    const ontology = JSON.parse(readFileSync(new URL("../../../engines/graph-engine/data/ontology.json", import.meta.url), "utf8"));
    const defs = (schemas.report as unknown as { $defs: { CapabilityId: { enum: string[] } } }).$defs;
    expect([...defs.CapabilityId.enum].sort()).toEqual(Object.keys(ontology.capabilities).sort());
  });
});
