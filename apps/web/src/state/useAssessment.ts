// The assessment of a report version: the server's (in `summary.assessment`) or, when an older server left it out,
// the engine's, computed in the browser with `score.assess`. No scoring is done here.
import { useEffect, useState } from "react";
import type { Assessment, Report, VersionSummary } from "@mye/contracts";
import { assessReport } from "../lib/engine";

export type AssessmentState = { state: "loading" } | { state: "unavailable" } | { state: "ready"; assessment: Assessment; source: "server" | "browser" };

/** Engine assessment of `report` in the browser. `null` skips the work (idle, shown as loading). A result is returned only for the report it was computed from. */
export function useBrowserAssessment(report: Report | null): AssessmentState {
  const [res, setRes] = useState<{ for: Report; value: AssessmentState } | null>(null);
  useEffect(() => {
    if (!report) return;
    let live = true;
    assessReport(report).then(
      (assessment) => live && setRes({ for: report, value: { state: "ready", assessment, source: "browser" } }),
      () => live && setRes({ for: report, value: { state: "unavailable" } }),
    );
    return () => {
      live = false;
    };
  }, [report]);
  return report && res && res.for === report ? res.value : { state: "loading" };
}

/** Server assessment when the summary carries one, otherwise the browser's. */
export function useAssessment(report: Report | undefined, summary: Pick<VersionSummary, "assessment"> | undefined): AssessmentState {
  const server = summary?.assessment;
  const browser = useBrowserAssessment(report && !server ? report : null);
  if (server) return { state: "ready", assessment: server, source: "server" };
  if (!report) return { state: "loading" };
  return browser;
}
