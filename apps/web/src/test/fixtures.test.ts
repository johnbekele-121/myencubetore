import { describe, expect, it } from "vitest";
import { makeReport, makeRunEvents, makeSettingsView } from "./fixtures";

describe("fixtures", () => {
  it("report has 9 dimensions and every grounding kind", () => {
    const r = makeReport();
    expect(r.dimensions).toHaveLength(9);
    expect(new Set(r.findings.map((f) => f.grounding.kind))).toEqual(new Set(["cited", "graph", "estimate"]));
    expect(r.sources.length).toBeGreaterThan(0);
  });
  it("run events are seq-ordered from 0 and end with run.done", () => {
    const e = makeRunEvents();
    expect(e.map((x) => x.seq)).toEqual(e.map((_, i) => i));
    expect(e.at(-1)?.type).toBe("run.done");
  });
  it("settings carry no key material", () => {
    const s = makeSettingsView();
    expect(JSON.stringify(s)).not.toMatch(/apiKey/);
    expect(s.providers[0]?.keyLast4).toBe("0000");
  });
});
