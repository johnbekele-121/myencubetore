// The dimension table: score with band, confidence, weight share, rationale on demand, evidence count.
// On phones the shared Table turns each row into a stacked card.
import { useId, useState } from "react";
import type { Assessment, DimensionAssessment, Dimension } from "@mye/contracts";
import { Badge, Button, ScoreBar, Table, type TableColumn } from "@mye/ui";
import { anchorProps } from "../../anchors";
import { CONFIDENCE_LABEL, CONFIDENCE_TONE, fmtScore, isAssessed } from "../../lib/verdict";
import { isModel2 } from "./decisionText";
import { fmt } from "./parts";
import { bandName } from "./Rubric";

export type DimRow = {
  dim: Dimension;
  /** Engine view of this dimension; absent only if the assessment does not list it. */
  da: DimensionAssessment | undefined;
  findings: number;
  before: number | null | undefined;
};

/** Rationale on one line; the button reveals the full text and "What would change this". */
function RationaleCell({ dim, label }: { dim: Dimension; label: string }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  if (!isAssessed(dim)) return <span className="rp-muted">Not assessed yet</span>;
  if (!dim.rationale && !dim.wouldChange) return <span className="rp-muted">No rationale recorded</span>;
  return (
    <div className="rp-rationale">
      {dim.rationale ? (
        <p id={id} className="rp-rationale-text" data-open={open ? "true" : undefined}>
          {dim.rationale}
        </p>
      ) : null}
      {open && dim.wouldChange ? (
        <p className="rp-rationale-change">
          <b>What would change this: </b>
          {dim.wouldChange}
        </p>
      ) : null}
      <button type="button" className="rp-link" aria-expanded={open} aria-label={`${open ? "Show less" : "Show more"} rationale for ${label}`} onClick={() => setOpen(!open)}>
        {open ? "Show less" : "Show more"}
      </button>
    </div>
  );
}

export function DimensionTable({
  assessment,
  rows,
  names,
  gate,
  prev,
  selectedTab,
  slugOf,
  onOpenDimension,
  onEdit,
}: {
  assessment: Assessment | undefined;
  rows: DimRow[];
  names: (personaId: string) => string;
  gate: number | undefined;
  prev: number;
  selectedTab: string;
  slugOf: (label: string) => string;
  onOpenDimension: (dim: Dimension) => void;
  onEdit: (dim: Dimension) => void;
}) {
  const model2 = assessment ? isModel2(assessment) : false;
  const columns: TableColumn<DimRow>[] = [
    {
      id: "dimension",
      header: "Dimension",
      rowHeader: true,
      width: "11rem",
      cell: ({ dim, da }) => (
        <div className="rp-dimcell">
          <button type="button" className="rp-link rp-dimname" onClick={() => onOpenDimension(dim)} aria-label={`Show findings for ${dim.label}`}>
            {dim.label}
          </button>
          {model2 && da?.core ? (
            <Badge tone="accent" title="A core dimension for this lens: without enough evidence here the verdict cannot be Go">
              Core
            </Badge>
          ) : null}
          {dim.manual ? <Badge tone="accent">Manual</Badge> : null}
          <span className="rp-owner">{names(dim.owner)}</span>
        </div>
      ),
    },
    {
      id: "score",
      header: "Score",
      width: "11rem",
      cell: ({ dim, da, before }) => {
        if (!isAssessed(dim)) return <span className="rp-muted rp-unassessed">Not assessed</span>;
        const band = bandName(dim.key, da?.band);
        return (
          <div className="rp-scorecell">
            <ScoreBar value={dim.score} valueText={fmtScore(dim.score)} {...(gate !== undefined ? { gate } : {})} label={`${dim.label} score`} />
            {band ? <span className="rp-band-name">{band}</span> : null}
            {prev >= 1 && before !== undefined ? <span className="rp-muted rp-delta" title={`Version ${prev} scored ${before === null ? "nothing" : fmtScore(before)}`}>{before === null ? "New" : `${fmtScore(before)} → ${fmtScore(dim.score)} since v${prev}`}</span> : null}
          </div>
        );
      },
    },
    {
      id: "confidence",
      header: "Confidence",
      width: "6.5rem",
      cell: ({ dim, da }) =>
        !isAssessed(dim) || !da ? (
          <span className="rp-muted">-</span>
        ) : (
          <Badge tone={CONFIDENCE_TONE[da.confidence]} title="How much evidence backs this score">
            {CONFIDENCE_LABEL[da.confidence]}
          </Badge>
        ),
    },
    {
      id: "weight",
      header: "Weight",
      numeric: true,
      width: "5rem",
      cell: ({ da }) => (da ? `${(da.weightShare * 100).toFixed(0)}%` : <span className="rp-muted">-</span>),
    },
    {
      id: "rationale",
      header: "Why this score",
      cell: ({ dim }) => <RationaleCell dim={dim} label={dim.label} />,
    },
    {
      id: "evidence",
      header: "Evidence",
      width: "6.5rem",
      cell: ({ dim, da, findings }) => (
        <div className="rp-evcell">
          <button type="button" className="rp-link" onClick={() => onOpenDimension(dim)} aria-label={`Show ${findings === 1 ? "1 finding" : `${findings} findings`} for ${dim.label}`}>
            {findings === 1 ? "1 finding" : `${findings} findings`}
          </button>
          {isAssessed(dim) && da ? <span className="rp-muted">{da.evidence.citedSources === 1 ? "1 cited source" : `${da.evidence.citedSources} cited sources`}</span> : null}
        </div>
      ),
    },
    {
      id: "edit",
      header: <span className="rp-sr">Actions</span>,
      label: "Actions",
      width: "6.5rem",
      cell: ({ dim }) => (
        <Button size="sm" variant="ghost" onClick={() => onEdit(dim)} aria-label={`Edit score for ${dim.label}`} {...anchorProps("btn", `edit-score-${dim.key}`)}>
          Edit score
        </Button>
      ),
    },
  ];
  return (
    <Table
      label="Dimensions"
      columns={columns}
      rows={rows}
      rowKey={(r) => r.dim.key}
      rowProps={(r) => ({ anchor: anchorProps("dim", r.dim.key)["data-anchor"] })}
      isSelected={(r) => slugOf(r.dim.label) === selectedTab}
      empty="No dimensions scored yet."
      stack
    />
  );
}
