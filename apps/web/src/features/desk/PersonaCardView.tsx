import { Avatar, Badge, Card, type Tone } from "@mye/ui";
import { useAnchor } from "../../anchors";
import type { PersonaRun, PersonaStatus } from "../../state/runStore";
import { formatDuration } from "./format";
import { StreamPane } from "./StreamPane";

export interface ViewCard {
  id: string;
  name: string;
  initials: string;
  color: string;
}

export type ShownStatus = PersonaStatus | "not in run";

const TONE: Record<ShownStatus, Tone | "accent"> = { queued: "neutral", running: "accent", done: "good", failed: "crit", "not in run": "neutral" };
const TOOL_LABEL = { running: "running", ok: "ok", failed: "error" } as const;

export function PersonaCardView({
  card,
  run,
  status,
  expanded,
  onToggle,
}: {
  card: ViewCard;
  run: PersonaRun | undefined;
  status: ShownStatus;
  expanded: boolean;
  onToggle: () => void;
}) {
  const anchor = useAnchor("persona", card.id);
  const paneId = `desk-detail-${card.id}`;
  return (
    <Card as="article" {...anchor} tone={status === "failed" ? "crit" : "neutral"}>
      <button type="button" className="desk-persona-toggle" aria-expanded={expanded} aria-controls={expanded ? paneId : undefined} onClick={onToggle}>
        <Avatar initials={card.initials} color={card.color} />
        <span className="desk-persona-name">{card.name}</span>
        <Badge tone={TONE[status]} live={status === "running"}>
          {status}
        </Badge>
      </button>
      {status === "failed" ? <p className="desk-error">{run?.error ?? "Failed"}</p> : null}
      {expanded ? (
        <div id={paneId} className="desk-detail">
          {run?.durationMs !== undefined ? <p className="desk-muted">Took {formatDuration(run.durationMs)}</p> : null}
          <h4>Tool calls</h4>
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
          <h4>Output</h4>
          <StreamPane text={run?.text ?? ""} truncated={run?.textTruncated ?? false} label={`${card.name} output`} />
        </div>
      ) : null}
    </Card>
  );
}
