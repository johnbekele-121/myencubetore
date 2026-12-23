import type { Report, ReportPatch } from "@mye/contracts";

export const STAGES = ["dd", "prototype", "plan", "launch"] as const;
export type Stage = (typeof STAGES)[number];

/** Gate used when a report carries none (report.schema default). */
export const DEFAULT_GATE = 6.5;

export interface Idea {
  id: string;
  userId: string;
  raw: string;
  /** Clean title and one-sentence summary produced from `raw`; absent on old ideas or when the digest failed. */
  title?: string;
  summary?: string;
  stage: Stage;
  currentVersion: number; // 0 until the pipeline writes version 1
  createdAt: string;
}

export interface VersionSummary {
  version: number;
  author: string;
  reason: string;
  overall: number;
  createdAt: string;
}

export interface StoredVersion {
  report: Report;
  summary: VersionSummary;
  patch?: ReportPatch;
}
