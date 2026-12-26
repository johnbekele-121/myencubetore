// Loads and validates packages/contracts/rubrics/*.json against schemas/rubric.schema.json.
// Shared by scripts/gen.mjs (bundle) and test/rubrics.test.ts. One or more files must be present;
// any invalid file fails with a message naming the file and the problem.
import Ajv2020 from "ajv/dist/2020.js";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const rubricsDir = join(root, "rubrics");
export const rubricSchemaPath = join(root, "schemas", "rubric.schema.json");
const BANDS = [[1, 2], [3, 4], [5, 6], [7, 8], [9, 10]];

export class RubricError extends Error {
  constructor(file, problems) {
    super(`invalid rubric ${file}:\n  - ${problems.join("\n  - ")}`);
    this.name = "RubricError";
    this.file = file;
    this.problems = problems;
  }
}

/** Returns { [key]: rubric } sorted by key. Throws RubricError on the first invalid file. */
export async function loadRubrics(dir = rubricsDir, schemaPath = rubricSchemaPath) {
  const schema = JSON.parse(await readFile(schemaPath, "utf8"));
  const validate = new Ajv2020({ strict: false, allErrors: true }).compile(schema);
  const files = (await readdir(dir).catch(() => [])).filter((f) => f.endsWith(".json")).sort();
  if (files.length === 0) throw new Error(`no rubric files (*.json) found in ${dir}`);
  const out = {};
  for (const f of files) {
    let doc;
    try {
      doc = JSON.parse(await readFile(join(dir, f), "utf8"));
    } catch (e) {
      throw new RubricError(f, [`not valid JSON: ${e.message}`]);
    }
    const problems = [];
    if (!validate(doc)) {
      for (const e of validate.errors ?? []) problems.push(`${e.instancePath || "<root>"}: ${e.message}`);
    } else {
      if (f !== `${doc.key}.json`) problems.push(`file name must be ${doc.key}.json (key is "${doc.key}")`);
      BANDS.forEach((want, i) => {
        const got = doc.bands[i].range;
        if (got[0] !== want[0] || got[1] !== want[1]) {
          problems.push(`bands[${i}].range must be [${want}] (bands are ordered [1,2] [3,4] [5,6] [7,8] [9,10]), got [${got}]`);
        }
      });
    }
    if (problems.length) throw new RubricError(f, problems);
    out[doc.key] = doc;
  }
  return out;
}
