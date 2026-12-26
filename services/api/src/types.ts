import type { Idea, IdeaBrief, IntakeExchange, IntakeStatus, PartialScenario, Report, ReportPatch, VersionSummary } from "@mye/contracts";

export const STAGES = ["dd", "prototype", "plan", "launch"] as const;
export type Stage = (typeof STAGES)[number];

/** Gate used when a report carries none (report.schema default). */
export const DEFAULT_GATE = 6.5;

/** The stored idea, as the contract defines it (title/summary come from the digest, intake fields from the guided intake). */
export type { Idea };

/** The intake transcript kept beside the idea; never part of an Idea payload. `dirty`: answers saved but the model turn has not completed. */
export interface IntakeRecord {
  exchanges: IntakeExchange[];
  note?: string;
  dirty?: boolean;
}

/** All intake columns of an idea, written together. */
export interface IntakeSnapshot {
  status: IntakeStatus | null;
  brief: IdeaBrief | null;
  scenario: PartialScenario | null;
  record: IntakeRecord | null;
}

/** The stored summary of a version (contract). Versions stored before the scoring model 2 lack verdict, confidence and assessment. */
export type { VersionSummary };

export interface StoredVersion {
  report: Report;
  summary: VersionSummary;
  patch?: ReportPatch;
}
