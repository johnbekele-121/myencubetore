import { useEffect, useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { Button, ConfirmDialog, EmptyState, ErrorState, PageHeader, Skeleton, Stat, StatGroup, StatusDot } from "@mye/ui";
import { api, type PersonaCard, type StoredVersion } from "../../api/client";
import { useAnchor } from "../../anchors";
import { keys } from "../../state/invalidate";
import { useAssessment } from "../../state/useAssessment";
import { useQuery } from "../../state/useQuery";
import { trackRun } from "../../state/runWatcher";
import { personaList, useRun, type RunState } from "../../state/runStore";
import { formatCost, formatElapsed, formatTokens, WAVE_NAMES } from "./format";
import { relativeTime } from "../../lib/time";
import { RescoreRows, isRescoreRunId } from "./RescoreRows";
import { PersonaPanel, PersonaRow, type ShownStatus, type ViewCard } from "./PersonaRows";
import { ownedScores, type OwnedScore } from "./scores";
import "./desk.css";

const WAVES = [0, 1, 2, 3, 4];

function initialsOf(id: string): string {
  return id.slice(0, 2).toUpperCase();
}

const PHASE: Record<RunState["phase"], { label: string; tone: "good" | "crit" | "accent" | "neutral" }> = {
  idle: { label: "Idle", tone: "neutral" },
  connecting: { label: "Connecting", tone: "accent" },
  running: { label: "Running", tone: "accent" },
  done: { label: "Done", tone: "good" },
  error: { label: "Failed", tone: "crit" },
};

function Desk({ ideaId, runId, cards }: { ideaId: string; runId: string; cards: PersonaCard[] }) {
  const run = useRun(runId);
  // run end and new report versions refresh the other screens through the app-level watcher, not through this page
  useEffect(() => trackRun(ideaId, runId), [ideaId, runId]);
  const runs = useQuery(keys.runs(ideaId), (signal) => api.runs.list(ideaId, { signal }));
  const meta = runs.data?.find((r) => r.runId === runId);
  const cancelAnchor = useAnchor("btn", "cancel-run");
  const [confirming, setConfirming] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | undefined>();
  const [picked, setPicked] = useState<string | null | undefined>(undefined);
  const list = personaList(run);
  // default: the first running persona follows along; the user's explicit choice (or collapse) wins
  const selectedId = picked !== undefined ? picked : (list.find((p) => p.status === "running")?.id ?? null);

  // the latest report (shared with the Report screen, refreshed when a run adds a version) for each owner's scores
  const latest = useQuery<StoredVersion>(`report:${ideaId}:latest`, (signal) => api.reports.version(ideaId, "latest", { signal }));
  const asm = useAssessment(latest.data?.report, latest.data?.summary);
  const assessment = asm.state === "ready" ? asm.assessment : undefined;

  const known = new Set<string>(cards.map((c) => c.id));
  // personas outside the known cards; a stable string key so the memo only recomputes when the set changes
  const extraKey = list.filter((p) => !known.has(p.id)).map((p) => p.id).join("\n");
  const groups = useMemo(() => {
    const extras: ViewCard[] = extraKey ? extraKey.split("\n").map((id) => ({ id, name: id, initials: initialsOf(id), color: "" })) : [];
    const byWave: { wave: number; cards: ViewCard[] }[] = WAVES.map((w) => ({
      wave: w,
      cards: cards.filter((c) => c.wave === w),
    })).filter((g) => g.cards.length > 0);
    return extras.length ? [...byWave, { wave: -1, cards: extras }] : byWave;
  }, [cards, extraKey]);
  const nameOf = (id: string) => cards.find((c) => c.id === id)?.name ?? id;
  const selected = groups.flatMap((g) => g.cards).find((c) => c.id === selectedId);

  const statusOf = (id: string): ShownStatus => {
    const p = run.personas[id];
    if (p) return p.status;
    return run.order.length > 0 ? "not in run" : "queued";
  };

  // a persona that is queued or running is about to replace its scores, so the old ones are hidden until it finishes
  const scoresOf = (id: string): OwnedScore[] => {
    const st = statusOf(id);
    return st === "queued" || st === "running" ? [] : ownedScores(latest.data?.report, assessment, id);
  };

  const active = run.phase === "running" || run.phase === "connecting";
  const cancel = async () => {
    setCancelling(true);
    setCancelError(undefined);
    try {
      await api.runs.cancel(runId);
    } catch (e) {
      setCancelError(e instanceof Error ? e.message : "Cancel failed");
    } finally {
      setCancelling(false);
      setConfirming(false);
    }
  };

  const phase = PHASE[run.phase];
  const took = meta?.endedAt ? formatElapsed(meta.startedAt, meta.endedAt) : undefined;
  const total = list.length;
  const done = list.filter((p) => p.status === "done").length;

  // polite announcement of status changes only (a summary, never text deltas)
  const announcement = (() => {
    const counts: Record<string, number> = {};
    for (const p of list) counts[p.status] = (counts[p.status] ?? 0) + 1;
    const parts = (["running", "done", "failed", "queued"] as const).filter((s) => counts[s]).map((s) => `${counts[s]} ${s}`);
    return `Run ${run.phase}${parts.length ? `: ${parts.join(", ")}` : ""}`;
  })();

  return (
    <>
      <PageHeader
        title="Agent desk"
        description={
          <span className="desk-status">
            <StatusDot tone={phase.tone} pulse={active}>
              {phase.label}
            </StatusDot>
            {run.reconnecting > 0 ? (
              <StatusDot tone="warn">
                <span role="status">Reconnecting</span>
              </StatusDot>
            ) : null}
            {meta ? (
              <span title={meta.startedAt}>
                Started {relativeTime(meta.startedAt)}
                {took ? ` · took ${took}` : ""}
              </span>
            ) : null}
          </span>
        }
        actions={
          <>
            {run.phase === "running" ? (
              <Button variant="danger" loading={cancelling} disabled={cancelling} onClick={() => setConfirming(true)} {...cancelAnchor}>
                Cancel run
              </Button>
            ) : null}
            {run.phase === "done" ? (
              <Link className="mye-btn" data-variant="primary" data-size="md" to={`/ideas/${encodeURIComponent(ideaId)}/report`}>
                View report
              </Link>
            ) : null}
          </>
        }
      />
      <ConfirmDialog
        open={confirming}
        title="Cancel this run?"
        description="Personas that are still working stop now. Work already saved to the report is kept. You can start a new run afterwards."
        confirmLabel="Stop the run"
        cancelLabel="Keep running"
        tone="danger"
        busy={cancelling}
        onConfirm={() => void cancel()}
        onCancel={() => setConfirming(false)}
      />
      <div className="desk-sr" role="status" aria-live="polite">
        {announcement}
      </div>
      {run.error ? (
        <p className="desk-error" role="alert">
          {run.error.message}
        </p>
      ) : null}
      {cancelError ? (
        <p className="desk-error" role="alert">
          {cancelError}
        </p>
      ) : null}
      {run.failed.length > 0 ? <p className="desk-error">Failed personas: {run.failed.map(nameOf).join(", ")}</p> : null}

      <div role="group" aria-label="Run totals">
        <StatGroup>
          <Stat label="Personas done" value={`${done} / ${total}`} />
          <Stat label="Tokens in" value={run.totals ? formatTokens(run.totals.tokensIn) : "-"} />
          <Stat label="Tokens out" value={run.totals ? formatTokens(run.totals.tokensOut) : "-"} />
          <Stat
            label="Cost"
            value={run.totals ? (run.totals.costKnown ? formatCost(run.totals) : "—") : "-"}
            {...(run.totals && !run.totals.costKnown ? { delta: "no price set" } : {})}
          />
        </StatGroup>
      </div>

      <div className="desk-layout">
        <div className="desk-waves">
          {groups.map((g) => (
            <section key={g.wave} className="desk-wave" aria-label={g.wave < 0 ? "Other personas" : `Wave ${g.wave}`}>
              <h2>{g.wave < 0 ? "Other" : `Wave ${g.wave} · ${WAVE_NAMES[g.wave] ?? "run"}`}</h2>
              <ul className="desk-rows">
                {g.cards.map((c) => (
                  <PersonaRow
                    key={c.id}
                    card={c}
                    run={run.personas[c.id]}
                    status={statusOf(c.id)}
                    selected={selectedId === c.id}
                    panelId="desk-detail"
                    onSelect={() => setPicked(selectedId === c.id ? null : c.id)}
                    scores={scoresOf(c.id)}
                  />
                ))}
              </ul>
            </section>
          ))}
        </div>
        <aside className="desk-side" aria-label="Live output">
          {selected ? (
            <PersonaPanel card={selected} run={run.personas[selected.id]} status={statusOf(selected.id)} panelId="desk-detail" scores={scoresOf(selected.id)} />
          ) : (
            <p className="desk-muted desk-hint">Select a persona to follow its tool calls and output as they stream in.</p>
          )}
        </aside>
      </div>
      <RescoreRows ideaId={ideaId} cards={cards} />
    </>
  );
}

export default function DeskPage() {
  const { ideaId = "" } = useParams();
  const [params] = useSearchParams();
  const rawRun = params.get("run");
  // a re-score run has no pipeline to show: it appears as a row under the newest due-diligence run
  const runParam = rawRun && !isRescoreRunId(rawRun) ? rawRun : null;
  const runs = useQuery(runParam ? null : keys.runs(ideaId), (signal) => api.runs.list(ideaId, { signal }));
  const personas = useQuery("personas", (signal) => api.personas.list({ signal }));

  const newest = runs.data?.filter((r) => !isRescoreRunId(r.runId)).sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0))[0];
  const runId = runParam ?? newest?.runId;

  let body;
  if (!runParam && runs.loading) body = <Skeleton lines={4} />;
  else if (!runParam && runs.error) body = <ErrorState message={runs.error.message} onRetry={runs.refetch} />;
  else if (!runId) {
    body = (
      <EmptyState
        title="No run yet"
        description="Start a due-diligence run from the Workspace to watch the personas work."
        action={
          <Link className="mye-btn" data-variant="primary" data-size="md" to="/">
            Go to Workspace
          </Link>
        }
      />
    );
  } else if (personas.loading) body = <Skeleton lines={4} />;
  else if (personas.error) body = <ErrorState message={personas.error.message} onRetry={personas.refetch} />;
  else
    return (
      <section className="desk" aria-label="Agent desk">
        <Desk key={runId} ideaId={ideaId} runId={runId} cards={personas.data ?? []} />
      </section>
    );

  return (
    <section className="desk" aria-label="Agent desk">
      <PageHeader title="Agent desk" description="Follow each persona as it researches your idea." />
      {body}
    </section>
  );
}
