import type { IdeaBrief, PartialScenario } from "@mye/contracts";
import { LOCAL_USER_ID } from "../src/auth.js";
import type { Repo } from "../src/repo.js";

export const READY_RAW = "Hospital canteens sell surplus meals to night-shift staff.";
export const READY_BRIEF: IdeaBrief = { problem: "Night-shift staff find no hot food after midnight.", customer: "Night-shift hospital staff", payer: "The staff themselves", stage: "idea" };
export const READY_SCENARIO: PartialScenario = { market: "US", funding: "bootstrapped" };

/** Stores an idea whose intake is ready, so a run may start. */
export async function seedReadyIdea(repo: Repo, id: string, userId = LOCAL_USER_ID): Promise<void> {
  await repo.createIdea({
    id, userId, raw: READY_RAW, stage: "dd", currentVersion: 0, createdAt: "2026-12-22T00:00:00.000Z",
    intakeStatus: "ready", brief: READY_BRIEF, scenario: READY_SCENARIO,
  });
}
