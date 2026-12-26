import { useEffect, useId, useMemo, useState, type KeyboardEvent } from "react";
import { Link } from "react-router-dom";
import type { Dimension, Question } from "@mye/contracts";
import {
  Badge,
  Banner,
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Icon,
  PageHeader,
  Select,
  Skeleton,
  Stat,
  StatGroup,
  StatusDot,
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
import { fmt, indexFindings, slug } from "./parts";
import { CONFIDENCE_LABEL, CONFIDENCE_TONE, fmtScore, INCOMPLETE_NOTE, isAssessed, VERDICT_LABEL, VERDICT_TONE, type Assessment, type Verdict } from "../../lib/verdict";
import { useAssessment } from "../../state/useAssessment";
import { DecisionBlock } from "./Decision";
import { isModel2 } from "./decisionText";
import { DimensionTable, type DimRow } from "./Dimensions";
import { bandName, hasRubric, RubricPanel } from "./Rubric";
import { ScoreEditor } from "./ScoreEditor";
import { AssumptionsTable, FindingsList, SourcesTable } from "./sections";
import "./report.css";

function errorLines(e: unknown): string[] {
  if (e instanceof ApiError) {
    const b = e.body as StageRefusal | undefined;
    const extra = b && typeof b.overall === "number" ? [`overall ${fmt(b.overall)} vs gate ${fmt(b.gate)}${b.reason ? `: ${b.reason}` : ""}`] : [];
    return [e.error, ...e.messages, ...extra];
  }
  return [e instanceof Error ? e.message : "unknown error"];
}

/** The open question ids by dimension key (the Q&A link opens the first). */
function openByDimension(questions: Question[] | undefined): Map<string, Question[]> {
  const m = new Map<string, Question[]>();
  for (const q of questions ?? []) {
    if (q.status !== "open" || !q.dimensionKey) continue;
    m.set(q.dimensionKey, [...(m.get(q.dimensionKey) ?? []), q]);
  }
  return m;
}

/** Why Approve is off, in one sentence. Undefined only when it is on. */
function approveHint(past: boolean, stage: string | undefined, verdict: Verdict | undefined, state: "loading" | "ready" | "unavailable"): string | undefined {
  if (past) return `Already past due diligence (stage: ${stage}).`;
  if (verdict === undefined) return state === "loading" ? "Checking the verdict before Approve can be used." : undefined;
  switch (verdict) {
    case "go":
      return undefined;
    case "incomplete":
      return INCOMPLETE_NOTE;
    case "needs-evidence":
      return "Approve unlocks with a Go verdict. Add the evidence listed in the decision block.";
    case "conditional":
      return "Approve unlocks with a Go verdict. Meet the conditions listed in the decision block.";
    default:
      return "Approve is blocked while the verdict is No-go.";
  }
}

/** The dimension's own page: how it scored, why, and the rubric on demand. */
function DimensionDetail({ dim, assessment, owner }: { dim: Dimension; assessment: Assessment | undefined; owner: string }) {
  const [showRubric, setShowRubric] = useState(false);
  const panelId = useId();
  const da = assessment?.dimensions.find((d) => d.key === dim.key);
  const band = bandName(dim.key, da?.band);
  const assessed = isAssessed(dim);
  return (
    <>
      <p className="rp-note">
        {assessed
          ? `Scored ${fmtScore(dim.score)}${band ? ` (${band})` : ""} by ${owner}${da ? `, ${CONFIDENCE_LABEL[da.confidence].toLowerCase()} confidence` : ""}.`
          : `Not assessed yet (owner: ${owner}).`}
      </p>
      {assessed && dim.rationale ? <p className="rp-detail-text">{dim.rationale}</p> : null}
      {assessed && dim.wouldChange ? (
        <p className="rp-detail-text">
          <b>What would change this: </b>
          {dim.wouldChange}
        </p>
      ) : null}
      {hasRubric(dim.key) ? (
        <div className="rp-rubric-toggle">
          <Button
            size="sm"
            variant="secondary"
            aria-expanded={showRubric}
            aria-controls={showRubric ? panelId : undefined}
            onClick={() => setShowRubric(!showRubric)}
            {...anchorProps("btn", "show-rubric", dim.key)}
          >
            {showRubric ? "Hide rubric" : "Show rubric"}
          </Button>
        </div>
      ) : null}
      {showRubric ? <RubricPanel id={panelId} dimensionKey={dim.key} band={da?.band} /> : null}
    </>
  );
}

function ReportView({ ideaId, idea, stored }: { ideaId: string; idea: Idea | undefined; stored: StoredVersion }) {
  const { report, summary } = stored;
  const [editingKey, setEditingKey] = useState<string | null>(null);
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
  const openByDim = useMemo(() => openByDimension(questions.data?.questions), [questions.data]);
  const prev = report.version - 1;
  const diff = useQuery<ReportDiff>(prev >= 1 ? `report:${ideaId}:diff:${prev}:${report.version}` : null, (signal) =>
    api.reports.diff(ideaId, prev, report.version, { signal }),
  );
  const before = useMemo(() => new Map((diff.data?.scores ?? []).map((s) => [s.key, s.before])), [diff.data]);

  // the server's assessment of this version, or the engine's in the browser when an older server left it out
  const asm = useAssessment(report, summary);
  const assessment = asm.state === "ready" ? asm.assessment : undefined;
  const verdict = assessment?.verdict ?? summary.verdict;
  const labelOf = useMemo(() => {
    const m = new Map(report.dimensions.map((d) => [d.key, d.label]));
    return (key: string) => m.get(key) ?? key;
  }, [report.dimensions]);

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
  // when no verdict can be had at all the API decides (and refuses with a 409 if it must)
  const canApprove = !past && (verdict === undefined ? asm.state === "unavailable" : verdict === "go");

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
  const openDimension = (key: string) => {
    const d = report.dimensions.find((x) => x.key === key);
    if (d) setTab(slug(d.label));
  };

  useEffect(() => {
    if (tab !== "sources" || wantSource === null) return;
    const el = document.querySelector<HTMLElement>(`[data-anchor="${anchorProps("source", wantSource)["data-anchor"]}"]`);
    el?.scrollIntoView?.({ block: "center" });
    setWantSource(null);
  }, [tab, wantSource]);

  const rows: DimRow[] = report.dimensions.map((dim) => ({
    dim,
    da: assessment?.dimensions.find((d) => d.key === dim.key),
    findings: report.findings.filter((f) => f.dimension === dim.key).length,
    before: before.get(dim.key),
  }));

  const editing = report.dimensions.find((d) => d.key === editingKey);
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

  const why = approveHint(past, idea?.stage, verdict, asm.state);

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
              aria-describedby={!canApprove && why ? "rp-approve-why" : undefined}
              {...anchorProps("btn", "approve-prototype")}
            >
              Approve → Prototype
            </Button>
          </>
        }
      />
      {past && why ? <p className="rp-note">{why}</p> : null}
      {!canApprove && why ? (
        <p id="rp-approve-why" className="rp-note" data-testid="approve-why">
          {why}
        </p>
      ) : null}
      {approveErr.map((l, i) => (
        <p key={i} className="rp-err" role="alert">
          {l}
        </p>
      ))}
      <ConfirmDialog
        open={confirming}
        title="Approve for prototype?"
        description={`The idea moves from due diligence to the prototype stage with version ${report.version} (overall ${fmt(assessment?.overall ?? summary.overall)}, gate ${fmt(report.gate)}). Version history is kept.`}
        confirmLabel="Approve and continue"
        busy={approving}
        onConfirm={() => void approve()}
        onCancel={() => setConfirming(false)}
      />

      {assessment ? (
        <DecisionBlock ideaId={ideaId} assessment={assessment} label={labelOf} openQuestions={openByDim} anyOpenQuestions={(openQuestions ?? 0) > 0} onOpenDimension={openDimension} />
      ) : asm.state === "loading" ? (
        <div className="rp-decision" aria-busy="true" aria-label="Checking the verdict">
          <Skeleton height="5rem" />
        </div>
      ) : (
        <section className="rp-decision" aria-label="Decision">
          <div className="rp-decision-top">
            <div className="rp-decision-verdict" {...anchorProps("verdict", "gate")}>
              <span className="rp-kicker">Verdict</span>
              <b className="rp-verdict-label">{verdict ? <StatusDot tone={VERDICT_TONE[verdict]}>{VERDICT_LABEL[verdict]}</StatusDot> : "Not available"}</b>
              <span className="rp-note">The assessment could not be computed here (the API decides).</span>
            </div>
            <div className="rp-decision-fig" {...anchorProps("kpi", "overall")}>
              <span className="rp-kicker">Overall score</span>
              <b className="rp-fig">{`${fmt(summary.overall)} / 10`}</b>
              <span className="rp-note">{`Gate ${fmt(report.gate)}`}</span>
            </div>
            {summary.confidence ? (
              <div className="rp-decision-fig">
                <span className="rp-kicker">Confidence</span>
                <b className="rp-fig">
                  <Badge tone={CONFIDENCE_TONE[summary.confidence]}>{CONFIDENCE_LABEL[summary.confidence]}</Badge>
                </b>
              </div>
            ) : null}
          </div>
        </section>
      )}
      {assessment && !isModel2(assessment) ? (
        <p className="rp-note rp-legacy" data-testid="legacy-note">
          This report uses the earlier scoring. Re-run it as a new idea to get the new one.{" "}
          <Link to={`/ideas/${encodeURIComponent(ideaId)}/brief`}>Open the brief to re-run</Link>
        </p>
      ) : null}

      <StatGroup>
        <Stat label="Cited findings" value={grounding.cited} />
        <Stat label="From your profile" value={grounding.profile} />
        <Stat label="Estimates" value={grounding.estimate} />
        <Stat label={<Link to={`/ideas/${encodeURIComponent(ideaId)}/qa`}>Open questions</Link>} value={openQuestions ?? "-"} />
      </StatGroup>

      <section className="rp-block" aria-labelledby="rp-dims-h">
        <h2 id="rp-dims-h">Dimensions</h2>
        {asm.state === "unavailable" ? <Banner tone="info">Confidence, weights and bands are not available here.</Banner> : null}
        <DimensionTable
          assessment={assessment}
          rows={rows}
          names={names}
          gate={report.gate}
          prev={prev}
          selectedTab={tab}
          slugOf={slug}
          onOpenDimension={(d) => setTab(slug(d.label))}
          onEdit={(d) => setEditingKey(d.key)}
        />
      </section>
      {editing ? (
        <ScoreEditor key={editing.key} ideaId={ideaId} report={report} dim={editing} current={assessment} onClose={() => setEditingKey(null)} errorLines={errorLines} />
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
              <DimensionDetail key={activeDim.key} dim={activeDim} assessment={assessment} owner={names(activeDim.owner)} />
              <h3 className="rp-sub">Findings</h3>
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
