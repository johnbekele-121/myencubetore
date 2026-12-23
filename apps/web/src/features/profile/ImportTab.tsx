import { useState } from "react";
import { Button, Field, Input, Textarea } from "@mye/ui";
import { anchorProps } from "../../anchors";
import type { Api } from "../../api/client";
import { useDraft } from "../../state/useDraft";
import { invalidatePrefix } from "../../state/useQuery";
import { ProblemView, TIER_INFO, TierBadge } from "./common";
import { DocumentsSection, formatWhen } from "./Documents";
import { droppedSummary } from "./dropped";

export const MAX_IMPORT_CHARS = 50_000;

export { droppedSummary };

export function ImportTab({ api }: { api: Api }) {
  // pasted text and source label survive a tab switch and a refresh (sessionStorage, cleared after a successful import)
  const [text, setText, clearText] = useDraft("profile-import:text");
  const [sourceDraft, setSourceDraft, clearSource] = useDraft("profile-import:source");
  const [sourceTouched, setSourceTouched] = useState(false);
  const source = sourceTouched || sourceDraft !== "" ? sourceDraft : "paste";
  const setSource = (v: string) => {
    setSourceTouched(true);
    setSourceDraft(v);
  };
  const [importing, setImporting] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [problem, setProblem] = useState<unknown>(null);

  const over = text.length > MAX_IMPORT_CHARS;
  const canImport = text.trim().length > 0 && !over && source.trim().length > 0 && !importing;

  async function runImport() {
    setImporting(true);
    setProblem(null);
    setResult(null);
    try {
      const r = await api.profile.import({ text, source: source.trim() });
      setResult(r.reused && ["done", "queued", "processing"].includes(r.document.status) ? `Already imported on ${formatWhen(r.document.createdAt)}; nothing new to process.` : "Saved. Processing in the background…");
      clearText();
      clearSource();
      setSourceTouched(false);
      invalidatePrefix("profile:");
    } catch (e) {
      setProblem(e);
    } finally {
      setImporting(false);
    }
  }

  return (
    <div className="pf-stack">
      <section className="pf-block" aria-label="Import from text">
        <h3>Import from text</h3>
        <Field label="Source label">
          <Input value={source} maxLength={60} onChange={(e) => setSource(e.target.value)} />
        </Field>
        <Field
          label="Text to import"
          hint={
            <span aria-live="polite" className="pf-count" data-over={over || undefined}>
              {text.length.toLocaleString("en-US")} / {MAX_IMPORT_CHARS.toLocaleString("en-US")} characters
            </span>
          }
          {...(over ? { error: "That is over the limit. Split it into smaller imports." } : {})}
        >
          <Textarea rows={8} value={text} onChange={(e) => setText(e.target.value)} placeholder="Paste a CV, bio or notes about your skills and constraints." />
        </Field>
        <div className="row">
          <Button variant="primary" loading={importing} disabled={!canImport} onClick={() => void runImport()} {...anchorProps("btn", "import-profile")}>
            Import
          </Button>
        </div>
        {problem ? <ProblemView error={problem} /> : null}
        {result ? (
          <div className="pf-result" role="status">
            <p>{result}</p>
            <p className="pf-muted">Dropped sentences are counted, never kept or shown.</p>
          </div>
        ) : null}
        <p className="pf-muted">Identity details such as health, family or contact data are filtered out before anything is read by a model, and never stored.</p>
        <ul className="plain" aria-label="Tiers">
          {(Object.keys(TIER_INFO) as (keyof typeof TIER_INFO)[]).map((t) => (
            <li key={t} className="row">
              <TierBadge tier={t} /> <span className="pf-muted">{TIER_INFO[t].line}</span>
            </li>
          ))}
        </ul>
      </section>
      <DocumentsSection api={api} />
    </div>
  );
}
