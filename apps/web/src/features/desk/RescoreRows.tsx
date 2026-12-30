// Re-scores of a dimension after a founder answer, as compact rows (not a pipeline). Data comes from the question reads.
import { useMemo } from "react";
import type { Question } from "@mye/contracts";
import { Avatar, StatusDot, type Tone } from "@mye/ui";
import { api, type PersonaCard, type StoredVersion } from "../../api/client";
import { keys } from "../../state/invalidate";
import { useQuery } from "../../state/useQuery";
import { humanizeKey, resultText } from "../qa/rescore";

const TONE: Record<NonNullable<Question["rescore"]>["status"], Tone | "accent"> = { running: "accent", done: "good", unchanged: "neutral", failed: "crit", skipped: "neutral" };
const LABEL: Record<NonNullable<Question["rescore"]>["status"], string> = { running: "Running", done: "Done", unchanged: "Unchanged", failed: "Failed", skipped: "Skipped" };
const MAX_ROWS = 20;

/** A run id of a re-score (`rescore-<hex>`): never a due-diligence pipeline. */
export const isRescoreRunId = (id: string): boolean => id.startsWith("rescore-");

export function RescoreRows({ ideaId, cards }: { ideaId: string; cards: PersonaCard[] }) {
  const questions = useQuery(keys.questions(ideaId), (signal) => api.qa.questions(ideaId, { signal }));
  const latest = useQuery<StoredVersion>(`report:${ideaId}:latest`, (signal) => api.reports.version(ideaId, "latest", { signal }));
  const rows = useMemo(() => {
    const seen = new Set<string>();
    const out: { runId: string; rescore: NonNullable<Question["rescore"]> }[] = [];
    for (const q of questions.data?.questions ?? []) {
      const r = q.rescore;
      if (!r?.runId || seen.has(r.runId)) continue;
      seen.add(r.runId);
      out.push({ runId: r.runId, rescore: r });
    }
    return out.slice(-MAX_ROWS).reverse();
  }, [questions.data]);
  if (rows.length === 0) return null;
  return (
    <section className="desk-wave desk-rescores" aria-label="Re-scores">
      <h2>Re-scores after your answers</h2>
      <ul className="desk-rows">
        {rows.map(({ runId, rescore: r }) => {
          const dim = latest.data?.report.dimensions.find((d) => d.key === r.dimensionKey);
          const label = dim?.label ?? humanizeKey(r.dimensionKey);
          const card = cards.find((c) => c.id === dim?.owner);
          const owner = card?.name ?? (dim?.owner ? String(dim.owner) : "Persona");
          return (
            <li key={runId} className="desk-row desk-rescore" data-status={r.status}>
              <span className="desk-who">
                <Avatar initials={card?.initials ?? owner.slice(0, 2).toUpperCase()} color={card?.color} />
                <span className="desk-persona-name">{owner}</span>
              </span>
              <span className="desk-rescore-name">Re-score: {label}</span>
              <span className="desk-state">
                <StatusDot tone={TONE[r.status]} pulse={r.status === "running"}>
                  {LABEL[r.status]}
                </StatusDot>
              </span>
              <span className="desk-act desk-rescore-result" data-failed={r.status === "failed" ? "true" : undefined}>
                {resultText(r)}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
