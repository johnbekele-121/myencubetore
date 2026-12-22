import { useEffect, useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { Badge, Button, EmptyState, ErrorState, Spinner } from "@mye/ui";
import { api, type PersonaCard } from "../../api/client";
import { useAnchor } from "../../anchors";
import { invalidate, invalidatePrefix, useQuery } from "../../state/useQuery";
import { personaList, useRun, type RunState } from "../../state/runStore";
import { formatCost, formatTokens } from "./format";
import { PersonaCardView, type ShownStatus, type ViewCard } from "./PersonaCardView";
import "./desk.css";

const WAVES = [0, 1, 2, 3, 4];

function initialsOf(id: string): string {
  return id.slice(0, 2).toUpperCase();
}

function RunHeader({ ideaId, runId, run }: { ideaId: string; runId: string; run: RunState }) {
  const cancelAnchor = useAnchor("btn", "cancel-run");
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | undefined>();
  const active = run.phase === "running" || run.phase === "connecting";
  const cancel = async () => {
    setCancelling(true);
    setCancelError(undefined);
    try {
      await api.runs.cancel(runId);
    } catch (e) {
      setCancelError(e instanceof Error ? e.message : "Cancel failed");
      setCancelling(false);
    }
  };
  const tone = run.phase === "done" ? "good" : run.phase === "error" ? "crit" : "accent";
  return (
    <header className="desk-head" aria-label="Run">
      <h2>Run</h2>
      <Badge tone={tone} live={active}>
        {run.phase}
      </Badge>
      {run.reconnecting > 0 ? (
        <Badge tone="warn">
          <span role="status">Reconnecting</span>
        </Badge>
      ) : null}
      <dl className="desk-totals" aria-label="Run totals">
        <div>
          <dt>Tokens in</dt>
          <dd>{run.totals ? formatTokens(run.totals.tokensIn) : "-"}</dd>
        </div>
        <div>
          <dt>Tokens out</dt>
          <dd>{run.totals ? formatTokens(run.totals.tokensOut) : "-"}</dd>
        </div>
        <div>
          <dt>Cost</dt>
          <dd>{run.totals ? formatCost(run.totals) : "-"}</dd>
        </div>
      </dl>
      <span className="desk-spacer" />
      {run.phase === "running" ? (
        <Button variant="danger" size="sm" loading={cancelling} disabled={cancelling} onClick={() => void cancel()} {...cancelAnchor}>
          Cancel run
        </Button>
      ) : null}
      {run.phase === "done" ? <Link to={`/ideas/${encodeURIComponent(ideaId)}/report`}>View report</Link> : null}
      {run.error ? <p className="desk-error">{run.error.message}</p> : null}
      {cancelError ? <p className="desk-error">{cancelError}</p> : null}
      {run.failed.length > 0 ? <p className="desk-error">Failed personas: {run.failed.join(", ")}</p> : null}
    </header>
  );
}

function Desk({ ideaId, runId, cards }: { ideaId: string; runId: string; cards: PersonaCard[] }) {
  const run = useRun(runId);
  const lastVersion = run.versions.length > 0 ? run.versions[run.versions.length - 1]!.version : undefined;
  // fresh data for the other screens: once per phase transition / new report version
  useEffect(() => {
    if (run.phase !== "done" && run.phase !== "error" && lastVersion === undefined) return;
    invalidate("ideas");
    invalidate(`idea:${ideaId}`);
    invalidatePrefix(`report:${ideaId}:`);
    invalidate(`runs:${ideaId}`);
    invalidate(`questions:${ideaId}`);
  }, [run.phase, lastVersion, ideaId]);
  const [picked, setPicked] = useState<string | null | undefined>(undefined);
  const list = personaList(run);
  // default: the first running persona follows along; the user's explicit choice (or collapse) wins
  const expandedId = picked !== undefined ? picked : (list.find((p) => p.status === "running")?.id ?? null);

  const known = new Set<string>(cards.map((c) => c.id));
  const extras: ViewCard[] = list.filter((p) => !known.has(p.id)).map((p) => ({ id: p.id, name: p.id, initials: initialsOf(p.id), color: "" }));
  const groups = useMemo(() => {
    const byWave: { wave: number; cards: ViewCard[] }[] = WAVES.map((w) => ({ wave: w, cards: cards.filter((c) => c.wave === w) })).filter((g) => g.cards.length > 0);
    return extras.length ? [...byWave, { wave: -1, cards: extras }] : byWave;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cards, extras.length]);

  const statusOf = (id: string): ShownStatus => {
    const p = run.personas[id];
    if (p) return p.status;
    return run.order.length > 0 ? "not in run" : "queued";
  };

  // polite announcement of status changes only (a summary, never text deltas)
  const announcement = (() => {
    const counts: Record<string, number> = {};
    for (const p of list) counts[p.status] = (counts[p.status] ?? 0) + 1;
    const parts = (["running", "done", "failed", "queued"] as const).filter((s) => counts[s]).map((s) => `${counts[s]} ${s}`);
    return `Run ${run.phase}${parts.length ? `: ${parts.join(", ")}` : ""}`;
  })();

  return (
    <>
      <RunHeader ideaId={ideaId} runId={runId} run={run} />
      <div className="desk-sr" role="status" aria-live="polite">
        {announcement}
      </div>
      {groups.map((g) => (
        <section key={g.wave} className="desk-wave" aria-label={g.wave < 0 ? "Other personas" : `Wave ${g.wave}`}>
          <h2>{g.wave < 0 ? "Other" : `Wave ${g.wave}`}</h2>
          <div className="desk-grid">
            {g.cards.map((c) => (
              <PersonaCardView
                key={c.id}
                card={c}
                run={run.personas[c.id]}
                status={statusOf(c.id)}
                expanded={expandedId === c.id}
                onToggle={() => setPicked(expandedId === c.id ? null : c.id)}
              />
            ))}
          </div>
        </section>
      ))}
    </>
  );
}

export default function DeskPage() {
  const { ideaId = "" } = useParams();
  const [params] = useSearchParams();
  const runParam = params.get("run");
  const runs = useQuery(runParam ? null : `runs:${ideaId}`, (signal) => api.runs.list(ideaId, { signal }));
  const personas = useQuery("personas", (signal) => api.personas.list({ signal }));

  const newest = runs.data?.slice().sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0))[0];
  const runId = runParam ?? newest?.runId;

  let body;
  if (!runParam && runs.loading) body = <Spinner label="Loading runs" />;
  else if (!runParam && runs.error) body = <ErrorState message={runs.error.message} onRetry={runs.refetch} />;
  else if (!runId) {
    body = (
      <EmptyState
        title="No run yet"
        description="Start a due-diligence run from the Workspace to watch the personas work."
        action={<Link to="/">Go to Workspace</Link>}
      />
    );
  } else if (personas.loading) body = <Spinner label="Loading personas" />;
  else if (personas.error) body = <ErrorState message={personas.error.message} onRetry={personas.refetch} />;
  else body = <Desk key={runId} ideaId={ideaId} runId={runId} cards={personas.data ?? []} />;

  return (
    <section className="desk" aria-labelledby="page-title">
      <h1 id="page-title">Agent desk</h1>
      {body}
    </section>
  );
}
