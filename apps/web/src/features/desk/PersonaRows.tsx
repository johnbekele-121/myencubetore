// Persona rows and the live stream panel of the Agent desk (file name kept from the card layout).
import { Avatar, StatusDot, type Tone } from "@mye/ui";
import { useAnchor } from "../../anchors";
import type { PersonaRun, PersonaStatus } from "../../state/runStore";
import { formatDuration, lastLine } from "./format";
import { StreamPane } from "./StreamPane";

export interface ViewCard {
  id: string;
  name: string;
  initials: string;
  color: string;
}

export type ShownStatus = PersonaStatus | "not in run";

const TONE: Record<ShownStatus, Tone | "accent"> = {
  queued: "neutral",
  running: "accent",
  done: "good",
  failed: "crit",
  "not in run": "neutral",
};
export const STATUS_LABEL: Record<ShownStatus, string> = {
  queued: "Queued",
  running: "Running",
  done: "Done",
  failed: "Failed",
  "not in run": "Not in run",
};
const TOOL_LABEL = { running: "running", ok: "ok", failed: "error" } as const;

function activity(status: ShownStatus, run: PersonaRun | undefined): string {
  if (status === "failed") return run?.error ?? "Failed";
  if (status === "queued") return "Waiting for its wave";
  if (status === "not in run") return "Not part of this run";
  const tool = run?.tools.at(-1);
  if (status === "running" && tool && tool.state === "running") return `${tool.tool}: ${tool.summary}`;
  const line = run ? lastLine(run.text) : "";
  if (line) return line;
  return status === "done" ? "Finished" : "Starting";
}

export function PersonaRow({
  card,
  run,
  status,
  selected,
  panelId,
  onSelect,
}: {
  card: ViewCard;
  run: PersonaRun | undefined;
  status: ShownStatus;
  selected: boolean;
  panelId: string;
  onSelect: () => void;
}) {
  const anchor = useAnchor("persona", card.id);
  return (
    <li className="desk-row" {...anchor} data-status={status} data-selected={selected ? "true" : undefined}>
      <button
        type="button"
        className="desk-persona-toggle"
        aria-expanded={selected}
        aria-controls={selected ? panelId : undefined}
        onClick={onSelect}
      >
        <span className="desk-who">
          <Avatar initials={card.initials} color={card.color} />
          <span className="desk-persona-name">{card.name}</span>
        </span>
        <span className="desk-state">
          <StatusDot tone={TONE[status]} pulse={status === "running"}>
            {STATUS_LABEL[status]}
          </StatusDot>
        </span>
        <span className="desk-dur">{run?.durationMs !== undefined ? formatDuration(run.durationMs) : "-"}</span>
        <span className="desk-act" data-failed={status === "failed" ? "true" : undefined}>
          {activity(status, run)}
        </span>
      </button>
    </li>
  );
}

export function PersonaPanel({ card, run, status, panelId }: { card: ViewCard; run: PersonaRun | undefined; status: ShownStatus; panelId: string }) {
  return (
    <section id={panelId} className="desk-panel" aria-label={`${card.name} live output`}>
      <header className="desk-panel-head">
        <Avatar initials={card.initials} color={card.color} />
        <h2>{card.name}</h2>
        <StatusDot tone={TONE[status]} pulse={status === "running"}>
          {STATUS_LABEL[status]}
        </StatusDot>
      </header>
      {run?.durationMs !== undefined ? <p className="desk-muted">Took {formatDuration(run.durationMs)}</p> : null}
      <h3>Tool calls</h3>
      <div className="desk-pane" role="region" aria-label={`${card.name} tool calls`} tabIndex={0}>
        {run && run.tools.length > 0 ? (
          <ul className="desk-tools">
            {run.tools.map((t) => (
              <li key={t.callId}>
                <span className="desk-tool-name">{t.tool}</span>
                <span className="desk-tool-sum">{t.summary}</span>
                <span className="desk-tool-state" data-state={t.state}>
                  {TOOL_LABEL[t.state]}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="desk-muted">No tool calls yet.</p>
        )}
      </div>
      <h3>Output</h3>
      <StreamPane text={run?.text ?? ""} truncated={run?.textTruncated ?? false} label={`${card.name} output`} />
    </section>
  );
}
