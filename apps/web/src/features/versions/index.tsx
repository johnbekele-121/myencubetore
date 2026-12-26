import { useEffect, useMemo, useRef, useState } from "react";
import type { Finding } from "@mye/contracts";
import { Badge, Button, EmptyState, ErrorState, PageHeader, Skeleton, StatusDot, Table, type TableColumn } from "@mye/ui";
import { api, type PersonaCard, type ReportDiff, type VersionSummary } from "../../api/client";
import { anchorProps } from "../../anchors";
import { useIdeaId } from "../../app/useIdeaId";
import { useSetUrlParams, useUrlParam } from "../../state/useUrlState";
import { useQuery } from "../../state/useQuery";
import { fmt } from "../report/parts";
import { coverageText, CONFIDENCE_LABEL, CONFIDENCE_TONE, VERDICT_LABEL, VERDICT_TONE } from "../../lib/verdict";
import { exactTime, relativeTime } from "../../lib/time";
import "./versions.css";

function authorName(author: string, cards: PersonaCard[]): string {
  const [kind, id = ""] = author.split(":");
  if (kind === "founder") return "You";
  if (kind === "system") return "System";
  return cards.find((c) => c.id === id)?.name ?? (id || author);
}

function groundingLabel(f: Finding): string {
  const g = f.grounding;
  if (g.kind === "cited") return `Cited, ${g.sourceIds.length} source${g.sourceIds.length === 1 ? "" : "s"}`;
  if (g.kind === "graph") return "From your profile";
  return `Estimate: ${g.method}`;
}

type Row = { key: string; change: "Added" | "Removed" | "Changed"; kind: string; text: string; meta: string; before?: string; after?: string };

function direction(before: number | null, after: number | null): { label: string; tone: "good" | "crit" | "neutral" } {
  if (before === null || after === null) return { label: "n/a", tone: "neutral" };
  if (after > before) return { label: "Higher", tone: "good" };
  if (after < before) return { label: "Lower", tone: "crit" };
  return { label: "Same", tone: "neutral" };
}

function DiffView({ diff, cards }: { diff: ReportDiff; cards: PersonaCard[] }) {
  const name = (id: string) => cards.find((c) => c.id === id)?.name ?? id;
  const rows: Row[] = [
    ...diff.findingsAdded.map((f): Row => ({ key: `fa:${f.id}`, change: "Added", kind: "Finding", text: f.text, meta: `${name(f.persona)} · ${groundingLabel(f)}` })),
    ...diff.findingsRemoved.map((f): Row => ({ key: `fr:${f.id}`, change: "Removed", kind: "Finding", text: f.text, meta: `${name(f.persona)} · ${groundingLabel(f)}` })),
    ...diff.assumptionsAdded.map((a): Row => ({ key: `aa:${a.id}`, change: "Added", kind: "Assumption", text: a.text, meta: `Status: ${a.status}` })),
    ...diff.assumptionsRemoved.map((a): Row => ({ key: `ar:${a.id}`, change: "Removed", kind: "Assumption", text: a.text, meta: `Status: ${a.status}` })),
    ...diff.assumptionsChanged.map((c): Row => ({ key: `ac:${c.after.id}`, change: "Changed", kind: "Assumption", text: c.after.text, meta: "", before: `${c.before.text} (${c.before.status})`, after: `${c.after.text} (${c.after.status})` })),
    ...diff.sourcesAdded.map((s): Row => ({ key: `sa:${s.id}`, change: "Added", kind: "Source", text: s.title, meta: s.publisher })),
  ];
  const nothing = !diff.thesisChanged && diff.scores.length === 0 && rows.length === 0;
  const scoreCols: TableColumn<ReportDiff["scores"][number]>[] = [
    { id: "dim", header: "Dimension", rowHeader: true, cell: (s) => s.label },
    { id: "before", header: "Before", numeric: true, cell: (s) => fmt(s.before) },
    { id: "after", header: "After", numeric: true, cell: (s) => fmt(s.after) },
    { id: "dir", header: "Direction", cell: (s) => { const d = direction(s.before, s.after); return <StatusDot tone={d.tone}>{d.label}</StatusDot>; } },
  ];
  const rowCols: TableColumn<Row>[] = [
    { id: "change", header: "Change", width: "7rem", cell: (r) => <StatusDot tone={r.change === "Added" ? "good" : r.change === "Removed" ? "crit" : "warn"}>{r.change}</StatusDot> },
    { id: "kind", header: "Type", width: "7rem", cell: (r) => r.kind },
    {
      id: "text",
      header: "Before and after",
      cell: (r) =>
        r.before !== undefined ? (
          <span className="vs-text">
            <span className="vs-sub">Before</span>
            {r.before}
            <span className="vs-sub">After</span>
            {r.after}
          </span>
        ) : (
          <span className="vs-text">
            {r.change === "Removed" ? <span className="vs-sub">Before</span> : <span className="vs-sub">After</span>}
            {r.text}
            {r.meta ? <span className="vs-sub">{r.meta}</span> : null}
          </span>
        ),
    },
  ];
  return (
    <div className="vs-diff" aria-label={`Changes from version ${diff.from} to ${diff.to}`} role="group">
      <section className="vs-block">
        <h2>
          Version {diff.from} to version {diff.to}
        </h2>
        <p className="vs-note">
          Overall {fmt(diff.overall.before)} to {fmt(diff.overall.after)}.{diff.thesisChanged ? " Thesis changed." : ""}
          {nothing ? " No content changes." : ""}
        </p>
      </section>
      {diff.scores.length ? (
        <section className="vs-block">
          <h2>Scores changed ({diff.scores.length})</h2>
          <Table columns={scoreCols} rows={diff.scores} rowKey={(s) => s.key} label="Scores changed" />
        </section>
      ) : null}
      {rows.length ? (
        <section className="vs-block">
          <h2>Findings, assumptions and sources ({rows.length})</h2>
          <Table columns={rowCols} rows={rows} rowKey={(r) => r.key} label="Content changes" />
        </section>
      ) : null}
    </div>
  );
}

function VersionsView({ ideaId, versions, cards }: { ideaId: string; versions: VersionSummary[]; cards: PersonaCard[] }) {
  const sorted = useMemo(() => [...versions].sort((a, b) => a.version - b.version), [versions]);
  const latest = sorted[sorted.length - 1] as VersionSummary;
  const previous = sorted[sorted.length - 2];
  // the pair being shown lives in the URL (?from=&to=) so refresh and back/forward restore the diff
  const [fromParam] = useUrlParam("from");
  const [toParam] = useUrlParam("to");
  const setUrl = useSetUrlParams();
  const known = new Set(sorted.map((v) => v.version));
  const fromN = fromParam === "" ? NaN : Number(fromParam);
  const toN = toParam === "" ? NaN : Number(toParam);
  const asked = known.has(fromN) && known.has(toN) && fromN !== toN ? { from: fromN, to: toN } : null;
  const [picked, setPicked] = useState<number[] | null>(null);
  const selection = picked ?? (asked ? [asked.from, asked.to] : [(previous ?? latest).version, latest.version]);
  const from = Math.min(...selection);
  const to = Math.max(...selection);
  const canCompare = selection.length === 2 && from !== to;
  // a new latest version resets the picks and the shown diff (the compare defaults follow the list)
  const seenLatest = useRef(latest.version);
  useEffect(() => {
    if (seenLatest.current === latest.version) return;
    seenLatest.current = latest.version;
    setPicked(null);
    setUrl({ from: undefined, to: undefined }, { replace: true });
  }, [latest.version, setUrl]);
  const diff = useQuery<ReportDiff>(asked ? `report:${ideaId}:diff:${asked.from}:${asked.to}` : null, (signal) => api.reports.diff(ideaId, (asked as { from: number }).from, (asked as { to: number }).to, { signal }));

  const columns: TableColumn<VersionSummary>[] = [
    { id: "version", header: "Version", rowHeader: true, width: "6rem", cell: (v) => `Version ${v.version}` },
    { id: "when", header: "When", cell: (v) => <span title={exactTime(v.createdAt)}>{relativeTime(v.createdAt)}</span> },
    { id: "author", header: "Author", cell: (v) => authorName(v.author, cards) },
    { id: "what", header: "What changed", cell: (v) => <span className="vs-text">{v.reason}</span> },
    {
      id: "overall",
      header: "Overall",
      numeric: true,
      cell: (v) => (v.verdict === "incomplete" ? <span className="vs-sub">{v.assessment ? `${coverageText(v.assessment.assessed, v.assessment.total)}; provisional ${fmt(v.overall)}` : `Provisional ${fmt(v.overall)}`}</span> : fmt(v.overall)),
    },
    { id: "verdict", header: "Verdict", cell: (v) => (v.verdict ? <StatusDot tone={VERDICT_TONE[v.verdict]}>{VERDICT_LABEL[v.verdict]}</StatusDot> : <span className="vs-sub">Not recorded</span>) },
    {
      id: "confidence",
      header: "Confidence",
      cell: (v) => (v.verdict === "incomplete" ? <span className="vs-sub">Not meaningful yet</span> : v.confidence ? <Badge tone={CONFIDENCE_TONE[v.confidence]} title="How much evidence backs the scores">{CONFIDENCE_LABEL[v.confidence]}</Badge> : <span className="vs-sub">-</span>),
    },
  ];

  return (
    <>
      <PageHeader
        title="Versions"
        description={`${sorted.length} version${sorted.length === 1 ? "" : "s"}. Pick two to compare what changed.`}
        actions={
          <Button variant="primary" disabled={!canCompare} onClick={() => { setPicked(null); setUrl({ from: String(from), to: String(to) }); }} {...anchorProps("btn", "show-change")}>
            Show change
          </Button>
        }
      />
      <Table
        columns={columns}
        rows={[...sorted].reverse()}
        rowKey={(v) => String(v.version)}
        label="Versions"
        stack
        selection={{
          selected: selection.map(String),
          // at most two versions: a third pick replaces the oldest
          onChange: (keys) => setPicked(keys.map(Number).slice(-2)),
          rowLabel: (v) => `Select version ${v.version} to compare`,
          header: <span className="vs-sub">Compare</span>,
        }}
      />
      {asked && diff.loading ? <Skeleton lines={4} /> : null}
      {asked && diff.error && !diff.data ? <ErrorState title="Could not load the diff" message={diff.error.message} onRetry={diff.refetch} /> : null}
      {asked && diff.data ? <DiffView diff={diff.data} cards={cards} /> : null}
    </>
  );
}

function Plain({ children }: { children: React.ReactNode }) {
  return (
    <>
      <PageHeader title="Versions" description="What changed between report versions." />
      {children}
    </>
  );
}

function VersionsBody() {
  const ideaId = useIdeaId();
  const q = useQuery<VersionSummary[]>(ideaId ? `report:${ideaId}:versions` : null, (signal) => api.reports.versions(ideaId as string, { signal }));
  const personas = useQuery("personas", (signal) => api.personas.list({ signal }));
  if (!ideaId) return <Plain><EmptyState title="No idea selected" description="Pick an idea from the workspace." /></Plain>;
  if (q.loading) return <Plain><Skeleton lines={5} /></Plain>;
  if (q.error && !q.data) return <Plain><ErrorState title="Could not load versions" message={q.error.message} onRetry={q.refetch} /></Plain>;
  if (!q.data || q.data.length === 0) return <Plain><EmptyState title="No versions yet" description="Run the agent desk to produce the first version." /></Plain>;
  return <VersionsView key={ideaId} ideaId={ideaId} versions={q.data} cards={personas.data ?? []} />;
}

export default function VersionsPage() {
  return (
    <section aria-label="Versions page" className="vs">
      <VersionsBody />
    </section>
  );
}
