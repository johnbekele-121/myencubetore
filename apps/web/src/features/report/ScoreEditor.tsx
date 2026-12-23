import { useState } from "react";
import type { Dimension, Report, ReportPatch } from "@mye/contracts";
import { Button, Dialog, Field, Input } from "@mye/ui";
import { api, ApiError } from "../../api/client";
import { onReportWritten } from "../../state/invalidate";
import { invalidatePrefix } from "../../state/useQuery";
import { fmt } from "./parts";
import type { Verdict } from "../../lib/verdict";

export type Engine = { state: "loading" } | { state: "unavailable" } | ({ state: "ready" } & { overall: number; passesGate: boolean; verdict?: Verdict | undefined; assessed?: number | undefined; total?: number | undefined });

/** Dimension edit dialog: engine preview of the overall, then a manual `setScore` patch (the API stays the only writer). */
export function ScoreEditor({
  ideaId,
  report,
  dim,
  draft,
  onDraft,
  preview,
  errorLines,
}: {
  ideaId: string;
  report: Report;
  dim: Dimension;
  draft: string;
  onDraft: (key: string, v: string | undefined) => void;
  preview: Engine;
  errorLines: (e: unknown) => string[];
}) {
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string[]>([]);
  const [stale, setStale] = useState(false);
  // The version the user started from. Never read live: a background refresh must not move the 409 guard.
  const [base, setBase] = useState(report.version);
  const changed = report.version !== base;
  const num = draft.trim() === "" ? NaN : Number(draft);
  const valid = Number.isFinite(num) && num >= 0 && num <= 10;
  const close = () => onDraft(dim.key, undefined);

  async function save() {
    setSaving(true);
    setErr([]);
    setStale(false);
    const patch: ReportPatch = {
      ideaId,
      baseVersion: base,
      author: { kind: "founder", id: "local" },
      reason: `Manual score for ${dim.label}`,
      ops: [{ op: "setScore", dimension: dim.key, score: num, manual: true }],
    };
    try {
      await api.patches.submit(ideaId, patch);
      close();
      onReportWritten(ideaId);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) setStale(true);
      else setErr(errorLines(e));
      setSaving(false);
    }
  }

  const note = !valid
    ? "Enter a score between 0 and 10."
    : preview.state === "ready"
      ? `Preview: ${fmt(preview.overall)} (${preview.verdict === "incomplete" ? "incomplete: too few dimensions assessed" : preview.passesGate ? "passes the gate" : "below the gate"})`
      : preview.state === "loading"
        ? "Preview: computing..."
        : "Preview unavailable; you can still save.";

  return (
    <Dialog
      open
      onClose={close}
      title={`Edit score: ${dim.label}`}
      description={`Currently ${fmt(dim.score)}. The overall score is previewed with the engine before you save.`}
      footer={
        <>
          <Button disabled={saving} onClick={close}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!valid} loading={saving} onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <div className="rp-edit">
        <Field label="New score (0 to 10)">
          <Input
            type="number"
            inputMode="decimal"
            min={0}
            max={10}
            step={0.1}
            value={draft}
            onChange={(e) => onDraft(dim.key, e.target.value)}
          />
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
                onDraft(dim.key, String(dim.score));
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
