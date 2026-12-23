import { useEffect, useMemo, useRef, useState } from "react";
import { Badge, Button, Card, EmptyState, ErrorState, Spinner } from "@mye/ui";
import { api, type ReportDiff, type VersionSummary } from "../../api/client";
import { anchorProps } from "../../anchors";
import { useIdeaId } from "../../app/useIdeaId";
import { useSetUrlParams, useUrlParam } from "../../state/useUrlState";
import { useQuery } from "../../state/useQuery";
import { AssumptionRow, FindingRow, fmt, SourceRow } from "../report/parts";
import "../report/report.css";

function Section({ title, count, children }: { title: string; count: number; children: React.ReactNode }) {
  if (count === 0) return null;
  return (
    <Card title={`${title} (${count})`}>{children}</Card>
  );
}

function DiffView({ diff }: { diff: ReportDiff }) {
  const nothing =
    !diff.thesisChanged &&
    diff.scores.length + diff.findingsAdded.length + diff.findingsRemoved.length + diff.assumptionsAdded.length + diff.assumptionsRemoved.length + diff.assumptionsChanged.length + diff.sourcesAdded.length === 0;
  return (
    <div className="rp-diff" aria-label={`Changes from version ${diff.from} to ${diff.to}`}>
      <Card title={`Version ${diff.from} → ${diff.to}`}>
        <p>
          Overall {fmt(diff.overall.before)} → {fmt(diff.overall.after)}
        </p>
        {diff.thesisChanged ? <p>Thesis changed.</p> : null}
        {nothing ? <p className="rp-note">No content changes.</p> : null}
      </Card>
      <Section title="Scores changed" count={diff.scores.length}>
        <ul className="rp-list">
          {diff.scores.map((s) => (
            <li key={s.key} className="rp-finding">
              {s.label}: {fmt(s.before)} → {fmt(s.after)}
            </li>
          ))}
        </ul>
      </Section>
      <Section title="Findings added" count={diff.findingsAdded.length}>
        <ul className="rp-list">
          {diff.findingsAdded.map((f) => (
            <FindingRow key={f.id} finding={f} n={0} anchored={false} />
          ))}
        </ul>
      </Section>
      <Section title="Findings removed" count={diff.findingsRemoved.length}>
        <ul className="rp-list">
          {diff.findingsRemoved.map((f) => (
            <FindingRow key={f.id} finding={f} n={0} anchored={false} />
          ))}
        </ul>
      </Section>
      <Section title="Assumptions added" count={diff.assumptionsAdded.length}>
        <ul className="rp-list">
          {diff.assumptionsAdded.map((a) => (
            <AssumptionRow key={a.id} assumption={a} anchored={false} />
          ))}
        </ul>
      </Section>
      <Section title="Assumptions removed" count={diff.assumptionsRemoved.length}>
        <ul className="rp-list">
          {diff.assumptionsRemoved.map((a) => (
            <AssumptionRow key={a.id} assumption={a} anchored={false} />
          ))}
        </ul>
      </Section>
      <Section title="Assumptions changed" count={diff.assumptionsChanged.length}>
        <ul className="rp-list">
          {diff.assumptionsChanged.map((c) => (
            <li key={c.after.id} className="rp-finding">
              <p className="rp-finding-text">
                <b>{c.after.id}</b> was: {c.before.text} ({c.before.status})
              </p>
              <p className="rp-finding-text">
                now: {c.after.text} ({c.after.status})
              </p>
            </li>
          ))}
        </ul>
      </Section>
      <Section title="Sources added" count={diff.sourcesAdded.length}>
        <ul className="rp-list">
          {diff.sourcesAdded.map((s) => (
            <SourceRow key={s.id} source={s} anchored={false} />
          ))}
        </ul>
      </Section>
    </div>
  );
}

function VersionsView({ ideaId, versions }: { ideaId: string; versions: VersionSummary[] }) {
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
  const [picked, setPicked] = useState<{ from?: number; to?: number }>({});
  const to = picked.to ?? asked?.to ?? latest.version;
  const from = picked.from ?? asked?.from ?? (previous ?? latest).version;
  const setTo = (n: number) => setPicked((p) => ({ ...p, to: n }));
  const setFrom = (n: number) => setPicked((p) => ({ ...p, from: n }));
  const setAsked = (a: { from: number; to: number }) => {
    setPicked({});
    setUrl({ from: String(a.from), to: String(a.to) });
  };
  // a new latest version resets the picks and the shown diff (the compare defaults follow the list)
  const seenLatest = useRef(latest.version);
  useEffect(() => {
    if (seenLatest.current === latest.version) return;
    seenLatest.current = latest.version;
    setPicked({});
    setUrl({ from: undefined, to: undefined }, { replace: true });
  }, [latest.version, setUrl]);
  const diff = useQuery<ReportDiff>(asked ? `report:${ideaId}:diff:${asked.from}:${asked.to}` : null, (signal) => api.reports.diff(ideaId, (asked as { from: number }).from, (asked as { to: number }).to, { signal }));

  const options = sorted.map((v) => (
    <option key={v.version} value={v.version}>
      Version {v.version}
    </option>
  ));

  return (
    <div className="rp">
      <ul className="rp-list" aria-label="Versions">
        {sorted.map((v, i) => (
          <li key={v.version} className="rp-finding" data-version={v.version}>
            <p className="rp-finding-text">
              <b>Version {v.version}</b> {v.reason}
            </p>
            <p className="rp-meta">
              <span>{v.author}</span>
              <Badge>
                {i === 0 ? "n/a" : fmt((sorted[i - 1] as VersionSummary).overall)} → {fmt(v.overall)}
              </Badge>
              <span>{v.createdAt.slice(0, 10)}</span>
            </p>
          </li>
        ))}
      </ul>
      <div className="rp-pick">
        <label>
          Compare
          <select value={from} onChange={(e) => setFrom(Number(e.target.value))} aria-label="Compare from version">
            {options}
          </select>
        </label>
        <label>
          with
          <select value={to} onChange={(e) => setTo(Number(e.target.value))} aria-label="Compare to version">
            {options}
          </select>
        </label>
        <Button variant="primary" disabled={from === to} onClick={() => setAsked({ from, to })} {...anchorProps("btn", "show-change")}>
          Show change
        </Button>
      </div>
      {asked && diff.loading ? <Spinner label="Loading changes" /> : null}
      {asked && diff.error && !diff.data ? <ErrorState title="Could not load the diff" message={diff.error.message} onRetry={diff.refetch} /> : null}
      {asked && diff.data ? <DiffView diff={diff.data} /> : null}
    </div>
  );
}

function VersionsBody() {
  const ideaId = useIdeaId();
  const q = useQuery<VersionSummary[]>(ideaId ? `report:${ideaId}:versions` : null, (signal) => api.reports.versions(ideaId as string, { signal }));
  if (!ideaId) return <EmptyState title="No idea selected" description="Pick an idea from the workspace." />;
  if (q.loading) return <Spinner label="Loading versions" />;
  if (q.error && !q.data) return <ErrorState title="Could not load versions" message={q.error.message} onRetry={q.refetch} />;
  if (!q.data || q.data.length === 0) return <EmptyState title="No versions yet" description="Run the agent desk to produce the first version." />;
  return <VersionsView key={ideaId} ideaId={ideaId} versions={q.data} />;
}

export default function VersionsPage() {
  return (
    <section aria-labelledby="page-title" className="rp">
      <h1 id="page-title">Versions</h1>
      <VersionsBody />
    </section>
  );
}
