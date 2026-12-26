// The assessment of a report version: the server's (in `summary.assessment`) or, when an older server left it out,
// the engine's, computed in the browser with `score.assess`. No scoring is done here.
import { useEffect, useState } from "react";
import type { Assessment, Report, VersionSummary } from "@mye/contracts";
import { assessReport } from "../lib/engine";

export type AssessmentState = { state: "loading" } | { state: "unavailable" } | { state: "ready"; assessment: Assessment; source: "server" | "browser" };

/** Engine assessment of `report` in the browser. `null` skips the work (idle, shown as loading). */
export function useBrowserAssessment(report: Report | null): AssessmentState {
  const [res, setRes] = useState<AssessmentState>({ state: "loading" });
  useEffect(() => {
    if (!report) return;
    let live = true;
    setRes({ state: "loading" });
    assessReport(report).then(
      (assessment) => live && setRes({ state: "ready", assessment, source: "browser" }),
      () => live && setRes({ state: "unavailable" }),
    );
    return () => {
      live = false;
    };
  }, [report]);
  return res;
}

/** Server assessment when the summary carries one, otherwise the browser's. */
export function useAssessment(report: Report | undefined, summary: Pick<VersionSummary, "assessment"> | undefined): AssessmentState {
  const server = summary?.assessment;
  const browser = useBrowserAssessment(report && !server ? report : null);
  if (server) return { state: "ready", assessment: server, source: "server" };
  if (!report) return { state: "loading" };
  return browser;
}
