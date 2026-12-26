// Scoring rubrics, one per dimension key. Bundled by `pnpm gen` from ../rubrics/*.json into
// ../gen/rubrics.json. Consumers: `import { rubrics } from "@mye/contracts/rubrics"`.
import type { Rubric } from "../gen/ts/rubric.js";
import bundle from "../gen/rubrics.json" with { type: "json" };

export type { Rubric, Band } from "../gen/ts/rubric.js";

/** Rubric by dimension key (only the keys whose rubric file exists). */
export const rubrics: Readonly<Record<string, Rubric>> = bundle as unknown as Record<string, Rubric>;
