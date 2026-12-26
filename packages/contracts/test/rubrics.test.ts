import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script shared with gen.mjs
import { loadRubrics, rubricSchemaPath, rubricsDir, RubricError } from "../scripts/rubrics.mjs";
import { rubrics } from "../src/rubrics.js";

const IDENTITY = /\b(nationality|nationalities|age|ages|aged|health|religion|religious|family|families|appearance)\b/i;
const strings = (v: unknown): string[] =>
  typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(strings) : v && typeof v === "object" ? Object.values(v).flatMap(strings) : [];

const dimensionKeys = async (): Promise<string[]> => {
  const yaml = await readFile(new URL("../../../services/agents/dimensions.yaml", import.meta.url), "utf8");
  return [...yaml.matchAll(/^\s*-\s*\{\s*key:\s*([a-z_]+)\s*,/gm)].map((m) => m[1]!);
};

const validRubric = async () => JSON.parse(await readFile(join(rubricsDir, "market.json"), "utf8"));
const withFile = async (name: string, content: string) => {
  const dir = await mkdtemp(join(tmpdir(), "rubrics-"));
  await writeFile(join(dir, name), content);
  return dir;
};

describe("rubric files", () => {
  it("every file validates, is named after its key, and is in the bundle", async () => {
    const loaded = await loadRubrics();
    expect(Object.keys(loaded).length).toBeGreaterThanOrEqual(1);
    expect(Object.keys(rubrics).sort()).toEqual(Object.keys(loaded).sort());
    expect(rubrics).toEqual(loaded);
  });
  it("market.json is the ADR rubric: five bands in order", () => {
    expect(rubrics.market?.bands.map((b) => b.range)).toEqual([[1, 2], [3, 4], [5, 6], [7, 8], [9, 10]]);
  });
  it("every rubric key is a dimension in dimensions.yaml", async () => {
    const keys = await dimensionKeys();
    expect(keys.length).toBe(9);
    for (const k of Object.keys(rubrics)) expect(keys).toContain(k);
  });
  // Enabled once the other eight rubric files land (they are written separately).
  it.skipIf(Object.keys(rubrics).length < 9)("there is exactly one rubric per dimension key", async () => {
    expect(Object.keys(rubrics).sort()).toEqual((await dimensionKeys()).sort());
  });
  it("no rubric text contains an identity-attribute word", () => {
    for (const [key, r] of Object.entries(rubrics)) {
      for (const s of strings(r)) expect(IDENTITY.test(s), `${key}: ${s}`).toBe(false);
    }
  });
  it("the schema file is the one the bundler uses", async () => {
    expect(JSON.parse(await readFile(rubricSchemaPath, "utf8")).title).toBe("Rubric");
  });
});

describe("rubric bundler", () => {
  it("works with a single file and sorts by key", async () => {
    const dir = await withFile("market.json", JSON.stringify(await validRubric()));
    expect(Object.keys(await loadRubrics(dir))).toEqual(["market"]);
  });
  it("fails clearly on an empty directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rubrics-"));
    await expect(loadRubrics(dir)).rejects.toThrow(/no rubric files/);
  });
  it("fails naming the file on malformed JSON", async () => {
    const dir = await withFile("market.json", "{ nope");
    await expect(loadRubrics(dir)).rejects.toThrow(/market\.json.*not valid JSON/s);
  });
  it("fails naming the file and field on a schema violation", async () => {
    const r = await validRubric();
    r.bands.pop();
    const dir = await withFile("market.json", JSON.stringify(r));
    await expect(loadRubrics(dir)).rejects.toThrow(/invalid rubric market\.json[\s\S]*\/bands/);
  });
  it("fails on a missing required field and on an extra field", async () => {
    const r = await validRubric();
    delete r.evidenceHints;
    await expect(loadRubrics(await withFile("market.json", JSON.stringify(r)))).rejects.toBeInstanceOf(RubricError);
    await expect(loadRubrics(await withFile("market.json", JSON.stringify({ ...(await validRubric()), extra: 1 })))).rejects.toBeInstanceOf(RubricError);
  });
  it("fails when the file name does not match the key", async () => {
    const dir = await withFile("problem.json", JSON.stringify(await validRubric()));
    await expect(loadRubrics(dir)).rejects.toThrow(/file name must be market\.json/);
  });
  it("fails when bands are out of order", async () => {
    const r = await validRubric();
    [r.bands[0], r.bands[1]] = [r.bands[1], r.bands[0]];
    await expect(loadRubrics(await withFile("market.json", JSON.stringify(r)))).rejects.toThrow(/bands\[0\]\.range must be \[1,2\]/);
  });
  it("fails on too few or too many criteria", async () => {
    const r = await validRubric();
    r.bands[2].criteria = ["only one"];
    await expect(loadRubrics(await withFile("market.json", JSON.stringify(r)))).rejects.toThrow(/criteria/);
  });
});
