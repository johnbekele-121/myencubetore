import { describe, expect, it } from "vitest";
import { schemas } from "../src/schemas.js";

const defs = schemas.settings.$defs as Record<string, unknown>;
const READ = ["Provider", "ModelInfo", "TierMap", "TierRoute", "TierRef", "Limits", "Search", "Settings", "ProviderTestResult"];
const FORBIDDEN = new Set(["apiKey", "key", "secret"]);

function names(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) node.forEach((n) => names(n, out));
  else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (k === "properties" && v && typeof v === "object") {
        for (const p of Object.keys(v)) out.push(p);
      }
      names(v, out);
    }
  }
  return out;
}

describe("settings schema", () => {
  it("registers every $def", () => {
    expect(Object.keys(defs)).toEqual(
      expect.arrayContaining([...READ, "ProviderWrite", "SearchWrite", "TierMapWrite", "LimitsWrite"]),
    );
  });
  it("read defs have no key-bearing property and forbid extras", () => {
    for (const name of READ) {
      const def = defs[name];
      const found = names(def).filter((n) => FORBIDDEN.has(n));
      expect(found, name).toEqual([]);
      const walk = (n: unknown, path: string): void => {
        if (Array.isArray(n)) return n.forEach((x, i) => walk(x, `${path}/${i}`));
        if (!n || typeof n !== "object") return;
        const o = n as Record<string, unknown>;
        if (o.type === "object" && o.properties) expect(o.additionalProperties, `${name}${path}`).toBe(false);
        for (const [k, v] of Object.entries(o)) walk(v, `${path}/${k}`);
      };
      walk(def, "");
    }
  });
  it("read headers are names only", () => {
    const p = (defs.Provider as { properties: { headers: { type: string; items: { type: string } } } }).properties.headers;
    expect(p.type).toBe("array");
    expect(p.items.type).toBe("string");
  });
  it("write defs mark apiKey write-only with bounds", () => {
    for (const n of ["ProviderWrite", "SearchWrite"]) {
      const k = (defs[n] as { properties: { apiKey: Record<string, unknown> } }).properties.apiKey;
      expect(k).toMatchObject({ writeOnly: true, minLength: 8, maxLength: 512 });
    }
  });
  it("run.error accepts cancelled in events and runs", () => {
    const ev = JSON.stringify(schemas.events);
    const rs = schemas.runs.$defs.RunStatus.properties.error.properties.code.enum;
    expect(rs).toContain("cancelled");
    expect(ev).toContain('"cancelled"');
  });
});
