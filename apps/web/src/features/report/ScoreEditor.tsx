import { useMemo, useState } from "react";
import type { Assessment, Dimension, Report, ReportPatch } from "@mye/contracts";
import { Button, Dialog, Field, Input, Textarea } from "@mye/ui";
import { api, ApiError } from "../../api/client";
import { CONFIDENCE_LABEL, coverageText, provisionalText, VERDICT_LABEL } from "../../lib/verdict";
import { useBrowserAssessment } from "../../state/useAssessment";
import { onReportWritten } from "../../state/invalidate";
import { invalidatePrefix } from "../../state/useQuery";
import { fmt } from "./parts";

const MIN_RATIONALE = 3;
const MAX_RATIONALE = 600;

/**
 * The report as it would be after this manual score. Mirrors `setScore` with `manual: true`: the score and the optional
 * rationale replace the old ones, and the evidence list and "would change" text are cleared. The engine does the scoring.
 */
function edited(report: Report, dim: Dimension, score: number, rationale: string): Report {
  return {
    ...report,
    dimensions: report.dimensions.map((d) => {
      if (d.key !== dim.key) return d;
      const { rationale: _r, evidenceIds: _e, wouldChange: _w, ...rest } = d;
      return { ...rest, score, manual: true, assessed: true, ...(rationale ? { rationale } : {}) };
    }),
  };
}

/** Dimension edit dialog: engine preview of overall, confidence and verdict, then a manual `setScore` patch (the API stays the only writer). */
export function ScoreEditor({
  ideaId,
  report,
  dim,
  current,
  onClose,
  errorLines,
}: {
  ideaId: string;
  report: Report;
  dim: Dimension;
  /** Assessment of the report as it is now, for the before/after line. */
  current: Assessment | undefined;
  onClose: () => void;
  errorLines: (e: unknown) => string[];
}) {
  const startRationale = dim.manual ? (dim.rationale ?? "") : "";
  const [draft, setDraft] = useState(String(dim.score));
  const [rationale, setRationale] = useState(startRationale);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string[]>([]);
  const [stale, setStale] = useState(false);
  // The version the user started from. Never read live: a background refresh must not move the 409 guard.
  const [base, setBase] = useState(report.version);
  const changed = report.version !== base;
  const num = draft.trim() === "" ? NaN : Number(draft);
  const valid = Number.isFinite(num) && num >= 0 && num <= 10;
  const text = rationale.trim();
  const rationaleOk = text === "" || (text.length >= MIN_RATIONALE && text.length <= MAX_RATIONALE);
  const ok = valid && rationaleOk;

  const candidate = useMemo(() => (ok ? edited(report, dim, num, text) : null), [ok, report, dim, num, text]);
  const preview = useBrowserAssessment(candidate);

  async function save() {
    setSaving(true);
    setErr([]);
    setStale(false);
    const patch: ReportPatch = {
      ideaId,
      baseVersion: base,
      author: { kind: "founder", id: "local" },
      reason: `Manual score for ${dim.label}`,
      ops: [{ op: "setScore", dimension: dim.key, score: num, manual: true, ...(text ? { rationale: text } : {}) }],
    };
    try {
      await api.patches.submit(ideaId, patch);
      onClose();
      onReportWritten(ideaId);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) setStale(true);
      else setErr(errorLines(e));
      setSaving(false);
    }
  }

  const note = !valid
    ? "Enter a score between 0 and 10."
    : !rationaleOk
      ? `A rationale needs ${MIN_RATIONALE} to ${MAX_RATIONALE} characters, or leave it empty.`
      : preview.state === "ready"
        ? preview.assessment.verdict === "incomplete"
          ? `Preview: verdict Incomplete, ${coverageText(preview.assessment.assessed, preview.assessment.total)} (${provisionalText(fmt(preview.assessment.overall), preview.assessment.assessed, false).toLowerCase()})`
          : `Preview: overall ${fmt(preview.assessment.overall)} / 10, ${CONFIDENCE_LABEL[preview.assessment.confidence].toLowerCase()} confidence, verdict ${VERDICT_LABEL[preview.assessment.verdict]}${
            current && current.verdict !== preview.assessment.verdict ? ` (now ${VERDICT_LABEL[current.verdict]}, overall ${fmt(current.overall)})` : ""
          }`
        : preview.state === "loading"
          ? "Preview: computing..."
          : "Preview unavailable; you can still save.";

  return (
    <Dialog
      open
      onClose={onClose}
      title={`Edit score: ${dim.label}`}
      description={`Currently ${fmt(dim.score)}. The overall score, confidence and verdict are previewed with the engine before you save.`}
      footer={
        <>
          <Button disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!ok} loading={saving} onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <div className="rp-edit">
        <Field label="New score (0 to 10)">
          <Input type="number" inputMode="decimal" min={0} max={10} step={0.1} value={draft} onChange={(e) => setDraft(e.target.value)} />
        </Field>
        <Field label="Why this score (optional)" hint="Shown next to the score. Your score replaces the persona's rationale and evidence list.">
          <Textarea rows={3} maxLength={MAX_RATIONALE} value={rationale} onChange={(e) => setRationale(e.target.value)} />
        </Field>
        <p className="rp-note" aria-live="polite" data-testid="preview-overall">
          {note}
        </p>
        {changed ? (
          <p className="rp-err" role="alert">
            The report changed to version {report.version} while you were editing.{" "}
            <button
              type="button"
              className="rp-link"
              onClick={() => {
                setBase(report.version);
                setStale(false);
                setDraft(String(dim.score));
                setRationale(startRationale);
              }}
            >
              Reload values
            </button>
          </p>
        ) : null}
        {stale && !changed ? (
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
    </Dialog>
  );
}
