import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import { schemas } from "../src/schemas.js";

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
for (const s of Object.values(schemas)) ajv.addSchema(s);

const check = (def: string, v: unknown) => {
  const fn = ajv.getSchema(`${schemas.profile.$id}#/$defs/${def}`);
  if (!fn) throw new Error(`no def ${def}`);
  return fn(v);
};

const fact = { id: "python_prod", text: "Python in production", nodeType: "Skill", tier: "profile", confidence: "high", status: "pending", source: "paste", level: 3, props: { capabilities: ["b2b_sales"] } };
const node = { id: "python_prod", type: "Skill", label: "Python in production", tier: "profile", conf: "high", status: "confirmed", src: "import:paste", props: { capabilities: ["b2b_sales"] } };
const ctx = {
  graphVersion: 2,
  covered: [{ capability: "backend", evidence: ["python_prod"] }],
  gaps: [{ capability: "sales", status: "gap", plan: "partner" }, { capability: "design", status: "unknown", plan: null }],
  constraints: [{ id: "c_1" }],
  capacity: { hoursPerWeek: 12, hoursConfirmed: true },
  financeDerived: { ventureCashPerMonthPln: 1200, expensesConfirmed: false },
  planningStyle: [],
  neverUsed: ["nationality", "age"],
};
const doc = {
  id: "d_0a1b2c3d", source: "paste", createdAt: "2026-12-22T10:00:00+00:00", updatedAt: "2026-12-22T10:00:05+00:00",
  status: "done", chars: 120, kept: 3, dropped: { health: 1 }, facts: 2, invalid: 0, attempts: 1,
};
const importLog = { source: "paste", at: "2026-12-22T10:00:00+00:00", chars: 100, kept: 3, dropped: { health: 1 }, facts: 2 };

const valid: Record<string, unknown> = {
  Fact: fact,
  ImportRequest: { text: "I build services", source: "paste" },
  DocumentStatus: "processing",
  ProfileDocument: doc,
  ProfileDocumentDetail: { ...doc, text: "I build services." },
  DocumentList: { documents: [doc, { ...doc, id: "d_ffff0000", status: "failed", error: { code: "extraction_failed", message: "no usable facts" } }] },
  ImportAccepted: { document: { ...doc, status: "queued", facts: 0, attempts: 0 }, reused: false },
  FactList: { facts: [fact], imports: [importLog] },
  MergeRequest: { ids: ["a1", "b2"], text: "Merged" },
  OkResponse: { ok: true },
  CoverageResult: { rows: [{ capability: "sales", need: 2, have: 0, status: "gap", via: [], plan: "partner" }], founderFit: 6.5, agentContext: ctx },
  AgentContext: { graphVersion: 2, nodes: [node], edges: [{ s: "a1", rel: "HAS_SKILL", t: "b2" }], financeDerived: {}, coverage: ctx },
  ProfileGraph: { userId: "u", version: 1, nodes: [node], edges: [] },
  Error: { error: { code: "not_found", message: "no such fact" } },
};

const invalid: Record<string, unknown> = {
  Fact: { ...fact, nodeType: "Person" },
  ImportRequest: { text: "" },
  DocumentStatus: "waiting",
  ProfileDocument: { ...doc, id: "doc-1" },
  ProfileDocumentDetail: doc,
  DocumentList: { documents: [{ ...doc, text: "raw text is not part of the list" }] },
  ImportAccepted: { document: doc },
  FactList: { facts: [], imports: [{ ...importLog, extra: 1 }] },
  MergeRequest: { ids: ["only_one"], text: "Merged" },
  OkResponse: { ok: false },
  CoverageResult: { rows: [{ capability: "sales", need: 2, have: 0, status: "missing", via: [] }], founderFit: 6.5, agentContext: ctx },
  AgentContext: { graphVersion: 2, nodes: [], edges: [] },
  ProfileGraph: { userId: "u", version: 0, nodes: [], edges: [] },
  Error: { error: "not_found" },
};

describe("profile schema", () => {
  it("has a valid and an invalid sample for every payload def", () => {
    expect(Object.keys(valid).sort()).toEqual(Object.keys(invalid).sort());
  });
  for (const def of Object.keys(valid)) {
    it(`${def}: accepts the valid sample, rejects the invalid one`, () => {
      expect(check(def, valid[def]), JSON.stringify(ajv.errors)).toBe(true);
      expect(check(def, invalid[def])).toBe(false);
    });
  }
  it("rejects identity attribute properties", () => {
    expect(check("Fact", { ...fact, nationality: "x" })).toBe(false);
    expect(check("ImportRequest", { text: "x", age: 3 })).toBe(false);
  });
  it("defines no identity-attribute property names", () => {
    const forbidden = /^(nationality|age|health|religion|family|appearance|ethnicity|gender)$/i;
    const props: string[] = [];
    const walk = (n: unknown): void => {
      if (Array.isArray(n)) return n.forEach(walk);
      if (n && typeof n === "object") for (const [k, v] of Object.entries(n)) {
        if (k === "properties" && v && typeof v === "object") props.push(...Object.keys(v));
        walk(v);
      }
    };
    walk(schemas.profile);
    expect(props.filter((p) => forbidden.test(p) && p !== "neverUsed")).toEqual([]);
  });
  it("gap is the engine status for missing capabilities", () => {
    expect(check("CoverageResult", { ...(valid.CoverageResult as object), rows: [{ capability: "x", need: 1, have: 0, status: "gap", via: [] }] })).toBe(true);
  });
});
