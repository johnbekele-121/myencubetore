import { useEffect, useMemo, useState, type KeyboardEvent } from "react";
import { Link } from "react-router-dom";
import type { Dimension, Report } from "@mye/contracts";
import {
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Icon,
  PageHeader,
  ScoreBar,
  Select,
  Skeleton,
  Stat,
  StatGroup,
  StatusDot,
  Table,
  type TableColumn,
  useToast,
} from "@mye/ui";
import { api, ApiError, type Idea, type ReportDiff, type StageRefusal, type StoredVersion } from "../../api/client";
import { anchorProps, useAnchor } from "../../anchors";
import { saveBlob } from "../../lib/download";
import { useIdeaId } from "../../app/useIdeaId";
import { keys, onStageChanged } from "../../state/invalidate";
import { useQuery } from "../../state/useQuery";
import { useUrlParam } from "../../state/useUrlState";
import { ideaTitle } from "../../lib/idea";
import { countGrounding } from "./format";
import { relativeTime } from "../../lib/time";
import { previewOverall } from "./engine";
import { fmt, indexFindings, slug } from "./parts";
import { basedOn, INCOMPLETE_NOTE, isAssessed, VERDICT_LABEL } from "../../lib/verdict";
import { ScoreEditor, type Engine } from "./ScoreEditor";
import { AssumptionsTable, FindingsList, SourcesTable } from "./sections";
import "./report.css";

type EngineState = Engine;

/** Engine verdict/preview for the report's dimensions with optional draft scores swapped in (no arithmetic here). */
function useEngine(report: Report, drafts: Record<string, number>): EngineState {
  const [res, setRes] = useState<EngineState>({ state: "loading" });
  const dims = useMemo<Dimension[]>(
    () => report.dimensions.map((d) => (d.key in drafts ? { ...d, score: drafts[d.key] as number } : d)),
    [report.dimensions, drafts],
  );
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

const verdictText = (e: Engine): string =>
  e.state === "loading"
    ? "Checking gate"
    : e.state === "unavailable"
      ? "Gate check unavailable (the API decides)"
      : e.verdict === "incomplete"
        ? VERDICT_LABEL.incomplete
        : e.passesGate
          ? VERDICT_LABEL.go
          : VERDICT_LABEL["no-go"];

function errorLines(e: unknown): string[] {
  if (e instanceof ApiError) {
    const b = e.body as StageRefusal | undefined;
    const extra = b && typeof b.overall === "number" ? [`overall ${fmt(b.overall)} vs gate ${fmt(b.gate)}${b.reason ? `: ${b.reason}` : ""}`] : [];
    return [e.error, ...e.messages, ...extra];
  }
  return [e instanceof Error ? e.message : "unknown error"];
}

/** True under 640px (stacked dimension rows instead of the table). */
function useNarrow(): boolean {
  const q = "(max-width: 639px)";
  const [n, setN] = useState(() => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(q).matches);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const m = window.matchMedia(q);
    const on = () => setN(m.matches);
    on();
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return n;
}

type DimRow = { dim: Dimension; findings: number; before: number | null | undefined };

function ReportView({ ideaId, idea, stored }: { ideaId: string; idea: Idea | undefined; stored: StoredVersion }) {
  const { report, summary } = stored;
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [rawTab, setTab] = useUrlParam("tab", "summary");
  const [confirming, setConfirming] = useState(false);
  const [approving, setApproving] = useState(false);
  const [approveErr, setApproveErr] = useState<string[]>([]);

  const personas = useQuery("personas", (signal) => api.personas.list({ signal }));
  const names = useMemo(() => {
    const m = new Map((personas.data ?? []).map((p) => [p.id as string, p.name]));
    return (id: string) => m.get(id) ?? id;
  }, [personas.data]);
  const questions = useQuery(keys.questions(ideaId), (signal) => api.qa.questions(ideaId, { signal }));
  const openQuestions = questions.data ? questions.data.questions.filter((q) => q.status === "open").length : undefined;
  const prev = report.version - 1;
  const diff = useQuery<ReportDiff>(prev >= 1 ? `report:${ideaId}:diff:${prev}:${report.version}` : null, (signal) =>
    api.reports.diff(ideaId, prev, report.version, { signal }),
  );
  const before = useMemo(() => new Map((diff.data?.scores ?? []).map((s) => [s.key, s.before])), [diff.data]);

  const numeric = useMemo(() => {
    const o: Record<string, number> = {};
    for (const [k, v] of Object.entries(drafts)) {
      const n = v.trim() === "" ? NaN : Number(v);
      if (Number.isFinite(n) && n >= 0 && n <= 10) o[k] = n;
    }
    return o;
  }, [drafts]);
  const base = useEngine(
    report,
    useMemo(() => ({}), []),
  );
  const preview = useEngine(report, numeric);

  const setDraft = (key: string, v: string | undefined) =>
    setDrafts((d) => {
      const next = { ...d };
      if (v === undefined) delete next[key];
      else next[key] = v;
      return next;
    });

  const toast = useToast();
  const exportAnchor = useAnchor("btn", "export-pdf");
  const [exporting, setExporting] = useState(false);
  async function exportPdf() {
    setExporting(true);
    try {
      const { blob, filename } = await api.reports.pdf(ideaId, report.version);
      saveBlob(blob, filename);
      toast.push({ message: `Report v${report.version} saved as PDF`, tone: "good" });
    } catch (e) {
      toast.push({ message: ["Could not export the PDF", ...errorLines(e)].join(": "), tone: "crit" });
    } finally {
      setExporting(false);
    }
  }

  const past = idea !== undefined && idea.stage !== "dd";
  const canApprove = !past && (base.state === "unavailable" || (base.state === "ready" && base.passesGate && base.verdict !== "incomplete"));

  async function approve() {
    setApproving(true);
    setApproveErr([]);
    try {
      await api.ideas.setStage(ideaId, "prototype");
      onStageChanged(ideaId);
    } catch (e) {
      setApproveErr(errorLines(e));
    } finally {
      setApproving(false);
      setConfirming(false);
    }
  }

  const indexed = useMemo(() => indexFindings(report.findings), [report.findings]);
  const grounding = useMemo(() => countGrounding(report.findings), [report.findings]);
  const [wantSource, setWantSource] = useState<number | null>(null);
  const openSource = (id: number) => {
    setWantSource(id);
    setTab("sources");
  };

  const sections = [
    { id: "summary", label: "Summary" },
    ...report.dimensions.map((d) => ({ id: slug(d.label), label: d.label })),
    { id: "sources", label: "Sources" },
    { id: "assumptions", label: "Assumptions" },
  ];
  const tab = sections.some((s) => s.id === rawTab) ? rawTab : "summary";
  const activeDim = report.dimensions.find((d) => slug(d.label) === tab);

  useEffect(() => {
    if (tab !== "sources" || wantSource === null) return;
    const el = document.querySelector<HTMLElement>(`[data-anchor="${anchorProps("source", wantSource)["data-anchor"]}"]`);
    el?.scrollIntoView?.({ block: "center" });
    setWantSource(null);
  }, [tab, wantSource]);

  const rows: DimRow[] = report.dimensions.map((dim) => ({
    dim,
    findings: report.findings.filter((f) => f.dimension === dim.key).length,
    before: before.get(dim.key),
  }));
  const dimColumns: TableColumn<DimRow>[] = [
    {
      id: "dimension",
      header: "Dimension",
      rowHeader: true,
      cell: ({ dim }) => (
        <div className="rp-dimcell">
          <button type="button" className="rp-link rp-dimname" onClick={() => setTab(slug(dim.label))} aria-label={`Show findings for ${dim.label}`}>
            {dim.label}
          </button>
          {dim.manual ? <Badge tone="accent">Manual</Badge> : null}
        </div>
      ),
    },
    { id: "owner", header: "Owner", cell: ({ dim }) => names(dim.owner), width: "11rem" },
    {
      id: "score",
      header: "Score",
      cell: ({ dim }) =>
        isAssessed(dim) ? (
          <ScoreBar value={dim.score} {...(report.gate !== undefined ? { gate: report.gate } : {})} label={`${dim.label} score`} />
        ) : (
          <span className="rp-muted rp-unassessed">Not assessed</span>
        ),
      width: "13rem",
    },
    {
      id: "change",
      header: `Change vs v${prev}`,
      numeric: true,
      cell: ({ dim, before: b }) =>
        !isAssessed(dim) ? (
          <span className="rp-muted">-</span>
        ) : prev < 1 ? (
          <span className="rp-muted">-</span>
        ) : b === undefined ? (
          <span className="rp-muted">Unchanged</span>
        ) : b === null ? (
          <span className="rp-muted">New</span>
        ) : (
          <span title={`Version ${prev} scored ${fmt(b)}`}>{`${fmt(b)} → ${fmt(dim.score)}`}</span>
        ),
      width: "9rem",
    },
    { id: "findings", header: "Findings", numeric: true, cell: ({ findings }) => findings, width: "6rem" },
    {
      id: "edit",
      header: <span className="rp-sr">Actions</span>,
      cell: ({ dim }) => (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => setDraft(dim.key, String(dim.score))}
          aria-label={`Edit score for ${dim.label}`}
          {...anchorProps("btn", `edit-score-${dim.key}`)}
        >
          Edit score
        </Button>
      ),
      width: "6.5rem",
    },
  ];

  const narrow = useNarrow();
  const editing = report.dimensions.find((d) => d.key in drafts);
  const onTabKey = (e: KeyboardEvent<HTMLElement>) => {
    const i = sections.findIndex((s) => s.id === tab);
    const go = (j: number) => {
      e.preventDefault();
      const s = sections[(j + sections.length) % sections.length];
      if (s) {
        setTab(s.id);
        requestAnimationFrame(() => document.getElementById(`rp-tab-${s.id}`)?.focus());
      }
    };
    if (e.key === "ArrowDown" || e.key === "ArrowRight") go(i + 1);
    else if (e.key === "ArrowUp" || e.key === "ArrowLeft") go(i - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(sections.length - 1);
  };

  const incomplete = base.state === "ready" && base.verdict === "incomplete";
  const gateTone = base.state === "ready" ? (incomplete ? "warn" : base.passesGate ? "good" : "crit") : "neutral";
  const caption = base.state === "ready" ? basedOn(base.assessed, base.total) : undefined;
  const why = past
    ? `Already past due diligence (stage: ${idea?.stage}).`
    : incomplete
      ? INCOMPLETE_NOTE
      : base.state === "ready" && !base.passesGate
        ? "Approve unlocks when the overall score reaches the gate."
        : undefined;

  return (
    <>
      <PageHeader
        title="Report"
        description={`${idea ? ideaTitle(idea, 72) : "Idea"} · Version ${report.version} · updated ${relativeTime(summary.createdAt)}`}
        actions={
          <>
            <Button loading={exporting} onClick={() => void exportPdf()} {...exportAnchor}>
              <Icon name="download" /> {exporting ? "Preparing PDF…" : "Export PDF"}
            </Button>
            <Link className="mye-btn" data-variant="secondary" data-size="md" to={`/ideas/${encodeURIComponent(ideaId)}/versions`}>
              View versions
            </Link>
            <Button
              variant="primary"
              disabled={!canApprove}
              loading={approving}
              onClick={() => setConfirming(true)}
              title={why}
              {...anchorProps("btn", "approve-prototype")}
            >
              Approve → Prototype
            </Button>
          </>
        }
      />
      {approveErr.map((l, i) => (
        <p key={i} className="rp-err" role="alert">
          {l}
        </p>
      ))}
      <ConfirmDialog
        open={confirming}
        title="Approve for prototype?"
        description={`The idea moves from due diligence to the prototype stage with version ${report.version} (overall ${fmt(summary.overall)}, gate ${fmt(report.gate)}). Version history is kept.`}
        confirmLabel="Approve and continue"
        busy={approving}
        onConfirm={() => void approve()}
        onCancel={() => setConfirming(false)}
      />

      <StatGroup>
        <Stat
          label="Overall score"
          value={caption ? `${fmt(summary.overall)} / 10` : fmt(summary.overall)}
          delta={caption ? `${caption}. Gate ${fmt(report.gate)}` : `Gate ${fmt(report.gate)}`}
          anchor={anchorProps("kpi", "overall")["data-anchor"]}
        />
        <div className="mye-stat" {...anchorProps("verdict", "gate")}>
          <span className="mye-stat-label">Verdict</span>
          <StatusDot tone={gateTone}>{verdictText(base)}</StatusDot>
          {why ? <span className="mye-stat-delta">{why}</span> : null}
        </div>
        <Stat label="Cited findings" value={grounding.cited} />
        <Stat label="From your profile" value={grounding.profile} />
        <Stat label="Estimates" value={grounding.estimate} />
        <Stat label={<Link to={`/ideas/${encodeURIComponent(ideaId)}/qa`}>Open questions</Link>} value={openQuestions ?? "-"} />
      </StatGroup>

      <section className="rp-block" aria-labelledby="rp-dims-h">
        <h2 id="rp-dims-h">Dimensions</h2>
        {narrow ? (
          <ul className="rp-dimlist" aria-label="Dimensions">
            {rows.map((r) => {
              const cell = (id: string) => dimColumns.find((c) => c.id === id)?.cell(r);
              return (
                <li key={r.dim.key} className="rp-dimrow" data-selected={slug(r.dim.label) === tab ? "true" : undefined}>
                  {cell("dimension")}
                  <div className="rp-dimmeta">
                    <span>{cell("owner")}</span>
                    {cell("score")}
                    <span>{cell("change")}</span>
                    <span>{r.findings === 1 ? "1 finding" : `${r.findings} findings`}</span>
                  </div>
                  <div>{cell("edit")}</div>
                </li>
              );
            })}
            {rows.length === 0 ? <li className="rp-muted">No dimensions scored yet.</li> : null}
          </ul>
        ) : (
          <Table
            label="Dimensions"
            columns={dimColumns}
            rows={rows}
            rowKey={(r) => r.dim.key}
            rowProps={(r) => ({ anchor: anchorProps("dim", r.dim.key)["data-anchor"] })}
            isSelected={(r) => slug(r.dim.label) === tab}
            empty="No dimensions scored yet."
          />
        )}
      </section>
      {editing ? (
        <ScoreEditor
          key={editing.key}
          ideaId={ideaId}
          report={report}
          dim={editing}
          draft={drafts[editing.key] ?? ""}
          onDraft={setDraft}
          preview={preview}
          errorLines={errorLines}
        />
      ) : null}

      <div className="rp-layout">
        <nav className="rp-rail" aria-label="Report sections">
          <div className="rp-rail-list" role="tablist" aria-orientation="vertical" aria-label="Report sections">
            {sections.map((s) => (
              <button
                key={s.id}
                id={`rp-tab-${s.id}`}
                type="button"
                role="tab"
                className="rp-railtab"
                aria-selected={tab === s.id}
                aria-controls="rp-panel"
                tabIndex={tab === s.id ? 0 : -1}
                onClick={() => setTab(s.id)}
                onKeyDown={onTabKey}
                {...anchorProps("tab", s.id)}
              >
                {s.label}
              </button>
            ))}
          </div>
          <Link className="rp-railtab rp-raillink" to={`/ideas/${encodeURIComponent(ideaId)}/qa`} {...anchorProps("tab", "qa")}>
            Q&amp;A
          </Link>
        </nav>
        <div className="rp-select">
          <label className="rp-note" htmlFor="rp-section-select">
            Section
          </label>
          <Select id="rp-section-select" value={tab} onChange={(e) => setTab(e.target.value)}>
            {sections.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </Select>
          <Link to={`/ideas/${encodeURIComponent(ideaId)}/qa`}>Open Q&amp;A</Link>
        </div>
        <div id="rp-panel" role="tabpanel" aria-labelledby={`rp-tab-${tab}`} className="rp-panel">
          {tab === "summary" ? (
            <>
              <h2>Thesis</h2>
              <p className="rp-thesis">{report.thesis}</p>
              <h2>Top findings</h2>
              <FindingsList items={indexed.slice(0, 5)} names={names} onOpenSource={openSource} empty="No findings yet" />
            </>
          ) : activeDim ? (
            <>
              <h2>{activeDim.label}</h2>
              <p className="rp-note">
                {isAssessed(activeDim) ? `Scored ${fmt(activeDim.score)} by ${names(activeDim.owner)}.` : `Not assessed yet (owner: ${names(activeDim.owner)}).`}
              </p>
              <FindingsList
                items={indexed.filter((x) => x.finding.dimension === activeDim.key)}
                names={names}
                onOpenSource={openSource}
                empty="No findings for this dimension yet"
              />
            </>
          ) : tab === "sources" ? (
            <>
              <h2>Sources</h2>
              <SourcesTable sources={report.sources} findings={report.findings} names={names} />
            </>
          ) : (
            <>
              <h2>Assumptions</h2>
              <AssumptionsTable assumptions={report.assumptions} />
            </>
          )}
        </div>
      </div>
    </>
  );
}

function ReportSkeleton() {
  return (
    <div className="rp-block" aria-busy="true" aria-label="Loading report">
      <Skeleton height="4rem" />
      <Skeleton lines={6} />
    </div>
  );
}

function Bare({ children }: { children: React.ReactNode }) {
  return (
    <>
      <PageHeader title="Report" description="Scores, findings and sources for the latest version." />
      {children}
    </>
  );
}

function ReportBody() {
  const ideaId = useIdeaId();
  const rep = useQuery<StoredVersion>(ideaId ? `report:${ideaId}:latest` : null, (signal) =>
    api.reports.version(ideaId as string, "latest", { signal }),
  );
  const idea = useQuery<Idea>(ideaId ? keys.idea(ideaId) : null, (signal) => api.ideas.get(ideaId as string, { signal }));

  if (!ideaId)
    return (
      <Bare>
        <EmptyState title="No idea selected" description="Pick an idea from the workspace." />
      </Bare>
    );
  if (rep.loading)
    return (
      <Bare>
        <ReportSkeleton />
      </Bare>
    );
  if (rep.error && !rep.data) {
    if (rep.error instanceof ApiError && rep.error.status === 404)
      return (
        <Bare>
          <EmptyState title="No report yet" description="Run the agent desk to produce the first version." />
        </Bare>
      );
    return (
      <Bare>
        <ErrorState title="Could not load the report" message={rep.error.message} onRetry={rep.refetch} />
      </Bare>
    );
  }
  if (!rep.data)
    return (
      <Bare>
        <EmptyState title="No report yet" />
      </Bare>
    );
  return <ReportView key={ideaId} ideaId={ideaId} idea={idea.data} stored={rep.data} />;
}

export default function ReportPage() {
  return (
    <section className="rp" aria-label="Report">
      <ReportBody />
    </section>
  );
}
