import { useEffect, useMemo, useState } from "react";
import type { Dimension, Report, ReportPatch } from "@mye/contracts";
import { Badge, Button, Card, EmptyState, ErrorState, Kpi, ScoreBar, Spinner, Tabs, type TabItem } from "@mye/ui";
import { api, ApiError, type Idea, type StoredVersion } from "../../api/client";
import { anchorProps } from "../../anchors";
import { useIdeaId } from "../../app/useIdeaId";
import { invalidate, invalidatePrefix, useQuery } from "../../state/useQuery";
import { previewOverall, type OverallPreview } from "./engine";
import { AssumptionRow, FindingRow, fmt, indexFindings, slug, SourceRow } from "./parts";
import "./report.css";

type Engine = { state: "loading" } | { state: "unavailable" } | ({ state: "ready" } & OverallPreview);

/** Engine verdict/preview for the report's dimensions with optional draft scores swapped in (no arithmetic here). */
function useEngine(report: Report, drafts: Record<string, number>): Engine {
  const [res, setRes] = useState<Engine>({ state: "loading" });
  const dims = useMemo<Dimension[]>(() => report.dimensions.map((d) => (d.key in drafts ? { ...d, score: drafts[d.key] as number } : d)), [report.dimensions, drafts]);
  useEffect(() => {
    let live = true;
    previewOverall({ dimensions: dims, ...(report.gate !== undefined ? { gate: report.gate } : {}) }).then(
      (r) => live && setRes({ state: "ready", ...r }),
      () => live && setRes({ state: "unavailable" }),
    );
    return () => {
      live = false;
    };
  }, [dims, report.gate]);
  return res;
}

const verdictText = (e: Engine): string => (e.state === "loading" ? "Checking gate" : e.state === "unavailable" ? "Gate check unavailable (the API decides)" : e.passesGate ? "Passes the gate" : "Below the gate");

function errorLines(e: unknown): string[] {
  if (e instanceof ApiError) {
    const b = e.body as { overall?: number; gate?: number; reason?: string } | undefined;
    const extra = b && typeof b.overall === "number" ? [`overall ${fmt(b.overall)} vs gate ${fmt(b.gate)}${b.reason ? `: ${b.reason}` : ""}`] : [];
    return [e.error, ...e.messages, ...extra];
  }
  return [e instanceof Error ? e.message : "unknown error"];
}

function DimensionCard({
  ideaId,
  report,
  dim,
  draft,
  onDraft,
  preview,
}: {
  ideaId: string;
  report: Report;
  dim: Dimension;
  draft: string | undefined;
  onDraft: (key: string, v: string | undefined) => void;
  preview: Engine;
}) {
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string[]>([]);
  const [stale, setStale] = useState(false);
  const editing = draft !== undefined;
  const num = draft === undefined || draft.trim() === "" ? NaN : Number(draft);
  const valid = Number.isFinite(num) && num >= 0 && num <= 10;

  async function save() {
    setSaving(true);
    setErr([]);
    setStale(false);
    const patch: ReportPatch = {
      ideaId,
      baseVersion: report.version,
      author: { kind: "founder", id: "local" },
      reason: `Manual score for ${dim.label}`,
      ops: [{ op: "setScore", dimension: dim.key, score: num, manual: true }],
    };
    try {
      await api.patches.submit(ideaId, patch);
      onDraft(dim.key, undefined);
      invalidatePrefix(`report:${ideaId}:`);
      invalidate(`idea:${ideaId}`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) setStale(true);
      else setErr(errorLines(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card as="article" title={dim.label} {...anchorProps("dim", dim.key)} actions={dim.manual ? <Badge tone="accent">manual</Badge> : undefined}>
      <ScoreBar value={dim.score} {...(report.gate !== undefined ? { gate: report.gate } : {})} label={`${dim.label} score`} />
      <p className="rp-dim-meta">
        <span>owner: {dim.owner}</span>
      </p>
      {editing ? (
        <div className="rp-edit">
          <label>
            <span className="rp-note">New score (0 to 10)</span>
            <input type="number" inputMode="decimal" min={0} max={10} step={0.1} value={draft} onChange={(e) => onDraft(dim.key, e.target.value)} aria-label={`New score for ${dim.label}`} />
          </label>
          <p className="rp-note" aria-live="polite">
            {!valid ? "Enter a score between 0 and 10." : preview.state === "ready" ? `Preview overall ${fmt(preview.overall)}: ${preview.passesGate ? "passes" : "below"} the gate` : preview.state === "loading" ? "Computing preview..." : "Preview unavailable; you can still save."}
          </p>
          <div className="rp-edit-row">
            <Button variant="primary" size="sm" disabled={!valid} loading={saving} onClick={() => void save()}>
              Save
            </Button>
            <Button size="sm" disabled={saving} onClick={() => onDraft(dim.key, undefined)}>
              Cancel
            </Button>
          </div>
          {stale ? (
            <p className="rp-err" role="alert">
              Report changed, reload.{" "}
              <button type="button" className="rp-link" onClick={() => invalidatePrefix(`report:${ideaId}:`)}>
                Reload
              </button>
            </p>
          ) : null}
          {err.map((l, i) => (
            <p key={i} className="rp-err" role="alert">
              {l}
            </p>
          ))}
        </div>
      ) : (
        <Button size="sm" onClick={() => onDraft(dim.key, String(dim.score))} aria-label={`Edit score for ${dim.label}`} {...anchorProps("btn", `edit-score-${dim.key}`)}>
          Edit score
        </Button>
      )}
    </Card>
  );
}

function ReportView({ ideaId, idea, stored }: { ideaId: string; idea: Idea | undefined; stored: StoredVersion }) {
  const { report, summary } = stored;
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [tab, setTab] = useState("summary");
  const [approving, setApproving] = useState(false);
  const [approveErr, setApproveErr] = useState<string[]>([]);

  const numeric = useMemo(() => {
    const o: Record<string, number> = {};
    for (const [k, v] of Object.entries(drafts)) {
      const n = v.trim() === "" ? NaN : Number(v);
      if (Number.isFinite(n) && n >= 0 && n <= 10) o[k] = n;
    }
    return o;
  }, [drafts]);
  const base = useEngine(report, useMemo(() => ({}), []));
  const preview = useEngine(report, numeric);
  const previewing = Object.keys(numeric).length > 0;

  const setDraft = (key: string, v: string | undefined) =>
    setDrafts((d) => {
      const next = { ...d };
      if (v === undefined) delete next[key];
      else next[key] = v;
      return next;
    });

  const past = idea !== undefined && idea.stage !== "dd";
  const canApprove = !past && (base.state === "unavailable" || (base.state === "ready" && base.passesGate));

  async function approve() {
    setApproving(true);
    setApproveErr([]);
    try {
      await api.ideas.setStage(ideaId, "prototype");
      invalidate(`idea:${ideaId}`);
      invalidate("ideas");
    } catch (e) {
      setApproveErr(errorLines(e));
    } finally {
      setApproving(false);
    }
  }

  const indexed = useMemo(() => indexFindings(report.findings), [report.findings]);
  const [wantSource, setWantSource] = useState<number | null>(null);
  const openSource = (id: number) => {
    setWantSource(id);
    setTab("sources");
  };
  useEffect(() => {
    if (tab !== "sources" || wantSource === null) return;
    const el = document.querySelector<HTMLElement>(`[data-anchor="${anchorProps("source", wantSource)["data-anchor"]}"]`);
    el?.scrollIntoView?.({ block: "center" });
    setWantSource(null);
  }, [tab, wantSource]);
  const findingList = (items: typeof indexed) =>
    items.length ? (
      <ul className="rp-list">
        {items.map(({ finding, n }) => (
          <FindingRow key={finding.id} finding={finding} n={n} onOpenSource={openSource} />
        ))}
      </ul>
    ) : (
      <EmptyState title="No findings yet" />
    );

  const personas = [...new Set(report.findings.map((f) => f.persona))];
  const items: TabItem[] = [
    {
      id: "summary",
      label: "Summary",
      tabProps: anchorProps("tab", "summary"),
      content: (
        <div className="rp-group">
          <p>{report.thesis}</p>
          <h4>Top findings</h4>
          {findingList(indexed.slice(0, 5))}
        </div>
      ),
    },
    ...report.dimensions.map<TabItem>((d) => ({
      id: slug(d.label),
      label: d.label,
      tabProps: anchorProps("tab", slug(d.label)),
      content: findingList(indexed.filter((x) => x.finding.dimension === d.key)),
    })),
    {
      id: "personas",
      label: "Persona assessments",
      tabProps: anchorProps("tab", "personas"),
      content: personas.length ? (
        personas.map((p) => (
          <div key={p} className="rp-group">
            <h4>{p}</h4>
            {findingList(indexed.filter((x) => x.finding.persona === p))}
          </div>
        ))
      ) : (
        <EmptyState title="No findings yet" />
      ),
    },
    {
      id: "sources",
      label: "Sources",
      tabProps: anchorProps("tab", "sources"),
      content: report.sources.length ? (
        <ul className="rp-list">
          {report.sources.map((s) => (
            <SourceRow key={s.id} source={s} />
          ))}
        </ul>
      ) : (
        <EmptyState title="No sources" />
      ),
    },
    {
      id: "assumptions",
      label: "Assumptions",
      tabProps: anchorProps("tab", "assumptions"),
      content: report.assumptions.length ? (
        <ul className="rp-list">
          {report.assumptions.map((a) => (
            <AssumptionRow key={a.id} assumption={a} />
          ))}
        </ul>
      ) : (
        <EmptyState title="No assumptions" />
      ),
    },
    {
      id: "qa",
      label: (
        <>
          Q&A <small>(coming in phase 5)</small>
        </>
      ),
      disabled: true,
      tabProps: anchorProps("tab", "qa"),
    },
  ];

  return (
    <div className="rp">
      <div className="rp-head">
        <Card title="Overall score">
          <Kpi value={fmt(summary.overall)} label={`vs gate ${fmt(report.gate)} (version ${report.version})`} anchor={anchorProps("kpi", "overall")["data-anchor"]} />
          {previewing ? (
            <p className="rp-note" aria-live="polite" data-testid="preview-overall">
              {preview.state === "ready" ? `Preview: ${fmt(preview.overall)} (${preview.passesGate ? "passes" : "below"} the gate)` : preview.state === "loading" ? "Preview: computing..." : "Preview unavailable"}
            </p>
          ) : null}
        </Card>
        <Card title="Gate verdict" tone={base.state === "ready" ? (base.passesGate ? "good" : "crit") : "neutral"}>
          <div className="rp-verdict" {...anchorProps("verdict", "gate")}>
            <b>{verdictText(base)}</b>
            <Button variant="primary" disabled={!canApprove} loading={approving} onClick={() => void approve()} {...anchorProps("btn", "approve-prototype")}>
              Approve → Prototype
            </Button>
            {past ? <p className="rp-note">Already past due diligence (stage: {idea?.stage}).</p> : null}
            {approveErr.map((l, i) => (
              <p key={i} className="rp-err" role="alert">
                {l}
              </p>
            ))}
          </div>
        </Card>
      </div>
      <div className="rp-dims">
        {report.dimensions.map((d) => (
          <DimensionCard key={d.key} ideaId={ideaId} report={report} dim={d} draft={drafts[d.key]} onDraft={setDraft} preview={preview} />
        ))}
      </div>
      <Tabs label="Report sections" items={items} value={tab} onChange={setTab} />
    </div>
  );
}

function ReportBody() {
  const ideaId = useIdeaId();
  const rep = useQuery<StoredVersion>(ideaId ? `report:${ideaId}:latest` : null, (signal) => api.reports.version(ideaId as string, "latest", { signal }));
  const idea = useQuery<Idea>(ideaId ? `idea:${ideaId}` : null, (signal) => api.ideas.get(ideaId as string, { signal }));

  if (!ideaId) return <EmptyState title="No idea selected" description="Pick an idea from the workspace." />;
  if (rep.loading) return <Spinner label="Loading report" />;
  if (rep.error && !rep.data) {
    if (rep.error instanceof ApiError && rep.error.status === 404) return <EmptyState title="No report yet" description="Run the agent desk to produce the first version." />;
    return <ErrorState title="Could not load the report" message={rep.error.message} onRetry={rep.refetch} />;
  }
  if (!rep.data) return <EmptyState title="No report yet" />;
  return <ReportView ideaId={ideaId} idea={idea.data} stored={rep.data} />;
}

/** The page title is always present (loading, empty and error states included). */
export default function ReportPage() {
  return (
    <section aria-labelledby="page-title" className="rp">
      <h1 id="page-title">Report</h1>
      <ReportBody />
    </section>
  );
}
