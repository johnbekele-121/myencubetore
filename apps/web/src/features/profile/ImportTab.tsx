import { useEffect, useState } from "react";
import { Badge, Button, Card, EmptyState, ErrorState, Spinner, useToast } from "@mye/ui";
import { anchorProps } from "../../anchors";
import type { Api, ProfileFact, ProfileFacts } from "../../api/client";
import { useDraft } from "../../state/useDraft";
import { invalidatePrefix, useQuery } from "../../state/useQuery";
import { KEYS, ProblemView, seg, TIER_INFO, TierBadge } from "./common";
import { profileProblem } from "./errors";
import { DocumentsSection, formatWhen } from "./Documents";
import { droppedSummary } from "./dropped";

export const MAX_IMPORT_CHARS = 50_000;
const MAX_MERGE_CHARS = 300;

export { droppedSummary };

function FactRow({ fact, selectable, selected, onSelect, onConfirm, onRemove, busy }: {
  fact: ProfileFact;
  selectable: boolean;
  selected: boolean;
  onSelect: (on: boolean) => void;
  onConfirm?: () => void;
  onRemove: () => void;
  busy: boolean;
}) {
  const id = seg(fact.id);
  return (
    <li className="pf-fact">
      {selectable ? (
        <input type="checkbox" checked={selected} onChange={(e) => onSelect(e.target.checked)} aria-label={`Select for merge: ${fact.text}`} />
      ) : null}
      <div className="pf-fact-body">
        <p className="pf-fact-text">{fact.text}</p>
        <div className="row">
          <TierBadge tier={fact.tier} />
          <Badge>{fact.nodeType}</Badge>
          <span className="muted">confidence {fact.confidence}</span>
          <span className="muted">from {fact.source}</span>
          {fact.tier === "private" ? <span className="muted">Agents only get derived numbers.</span> : null}
        </div>
      </div>
      <div className="row">
        {onConfirm ? (
          <Button size="sm" variant="primary" disabled={busy} onClick={onConfirm} aria-label={`Confirm: ${fact.text}`} {...anchorProps("btn", "confirm-fact", id)}>
            Confirm
          </Button>
        ) : null}
        <Button size="sm" variant="ghost" disabled={busy} onClick={onRemove} aria-label={`Remove: ${fact.text}`} {...anchorProps("btn", "remove-fact", id)}>
          Remove
        </Button>
      </div>
    </li>
  );
}

export function ImportTab({ api }: { api: Api }) {
  const toast = useToast();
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
  const [actionProblem, setActionProblem] = useState<unknown>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [mergeText, setMergeText] = useState<string | null>(null);
  const [merging, setMerging] = useState(false);

  const facts = useQuery<ProfileFacts>(KEYS.facts, (signal) => api.profile.facts(undefined, { signal }));
  const all = facts.data?.facts ?? [];
  const pending = all.filter((f) => f.status === "pending");
  const confirmed = all.filter((f) => f.status === "confirmed");

  // keep the selection to facts that still exist and are pending
  const pendingKey = pending.map((f) => f.id).join(",");
  useEffect(() => {
    const live = new Set(pendingKey.split(",").filter(Boolean));
    setSelected((s) => (s.size && [...s].some((id) => !live.has(id)) ? new Set([...s].filter((id) => live.has(id))) : s));
  }, [pendingKey]);

  const over = text.length > MAX_IMPORT_CHARS;
  const canImport = text.trim().length > 0 && !over && source.trim().length > 0 && !importing;

  async function runImport() {
    setImporting(true);
    setProblem(null);
    setResult(null);
    try {
      const r = await api.profile.import({ text, source: source.trim() });
      setResult(r.reused && ["done", "queued", "processing"].includes(r.document.status) ? `Already imported on ${formatWhen(r.document.createdAt)}; nothing new to process.` : "Saved. Processing in the background\u2026");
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

  async function act(id: string, fn: () => Promise<unknown>, done: string) {
    setBusyId(id);
    setActionProblem(null);
    try {
      await fn();
      toast.push({ message: done, tone: "good" });
      invalidatePrefix("profile:");
    } catch (e) {
      setActionProblem(e);
    } finally {
      setBusyId(null);
    }
  }

  async function runMerge() {
    if (mergeText === null) return;
    setMerging(true);
    setActionProblem(null);
    try {
      await api.profile.merge([...selected], mergeText.trim());
      toast.push({ message: "Facts merged", tone: "good" });
      setSelected(new Set());
      setMergeText(null);
      invalidatePrefix("profile:");
    } catch (e) {
      setActionProblem(e);
    } finally {
      setMerging(false);
    }
  }

  const firstSelected = pending.find((f) => selected.has(f.id));
  const toggle = (id: string, on: boolean) =>
    setSelected((s) => {
      const n = new Set(s);
      if (on) n.add(id);
      else n.delete(id);
      return n;
    });

  return (
    <div className="pf-stack">
      <Card>
        <h3>Tiers</h3>
        <ul className="plain pf-legend">
          {(Object.keys(TIER_INFO) as (keyof typeof TIER_INFO)[]).map((t) => (
            <li key={t}>
              <TierBadge tier={t} /> <span className="muted">{TIER_INFO[t].line}</span>
            </li>
          ))}
        </ul>
        <p className="muted">Identity details such as health, family or contact data are filtered out before anything is read by a model, and never stored.</p>
      </Card>

      <Card>
        <h3>Import from text</h3>
        <div className="field">
          <label htmlFor="pf-source">Source label</label>
          <input id="pf-source" value={source} maxLength={60} onChange={(e) => setSource(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="pf-text">Text to import</label>
          <textarea id="pf-text" rows={8} value={text} onChange={(e) => setText(e.target.value)} placeholder="Paste a CV, bio or notes about your skills and constraints." />
          <span className="hint" aria-live="polite" data-over={over || undefined}>
            {text.length.toLocaleString("en-US")} / {MAX_IMPORT_CHARS.toLocaleString("en-US")} characters
          </span>
          {over ? <p className="err">That is over the limit. Split it into smaller imports.</p> : null}
        </div>
        <Button variant="primary" loading={importing} disabled={!canImport} onClick={() => void runImport()} {...anchorProps("btn", "import-profile")}>
          Import
        </Button>
        {problem ? <ProblemView error={problem} /> : null}
        {result ? (
          <div className="result" role="status">
            <p>{result}</p>
            <p className="muted">Dropped sentences are counted, never kept or shown.</p>
          </div>
        ) : null}
      </Card>

      <DocumentsSection api={api} />

      {actionProblem ? <ProblemView error={actionProblem} /> : null}

      {facts.loading ? (
        <Spinner label="Loading facts" />
      ) : !facts.data ? (
        <ErrorState title="Could not load facts" message={profileProblem(facts.error).detail} onRetry={facts.refetch} />
      ) : (
        <>
          <Card>
            <div className="row between">
              <h3>Pending review ({pending.length})</h3>
              <Button size="sm" disabled={selected.size < 2 || merging} onClick={() => setMergeText(firstSelected?.text ?? "")} {...anchorProps("btn", "merge-facts")}>
                Merge selected ({selected.size})
              </Button>
            </div>
            {mergeText !== null ? (
              <div className="pf-merge">
                <div className="field">
                  <label htmlFor="pf-merge">Merged fact</label>
                  <textarea id="pf-merge" rows={2} maxLength={MAX_MERGE_CHARS} value={mergeText} onChange={(e) => setMergeText(e.target.value)} />
                  <span className="hint">{mergeText.length} / {MAX_MERGE_CHARS} characters. Merge only facts of the same type and tier.</span>
                </div>
                <div className="row">
                  <Button variant="primary" loading={merging} disabled={mergeText.trim().length < 2} onClick={() => void runMerge()} {...anchorProps("btn", "merge-submit")}>
                    Save merged fact
                  </Button>
                  <Button variant="ghost" onClick={() => setMergeText(null)}>
                    Cancel
                  </Button>
                </div>
              </div>
            ) : null}
            {pending.length === 0 ? (
              <EmptyState title="Nothing waiting" description="Imported facts appear here for you to confirm, merge or remove." />
            ) : (
              <ul className="plain pf-facts">
                {pending.map((f) => (
                  <FactRow
                    key={f.id}
                    fact={f}
                    selectable
                    selected={selected.has(f.id)}
                    onSelect={(on) => toggle(f.id, on)}
                    busy={busyId === f.id}
                    onConfirm={() => void act(f.id, () => api.profile.confirm(f.id), "Fact confirmed")}
                    onRemove={() => void act(f.id, () => api.profile.remove(f.id), "Fact removed")}
                  />
                ))}
              </ul>
            )}
          </Card>
          <Card>
            <h3>Confirmed facts ({confirmed.length})</h3>
            {confirmed.length === 0 ? (
              <EmptyState title="No confirmed facts yet" />
            ) : (
              <ul className="plain pf-facts">
                {confirmed.map((f) => (
                  <FactRow key={f.id} fact={f} selectable={false} selected={false} onSelect={() => {}} busy={busyId === f.id} onRemove={() => void act(f.id, () => api.profile.remove(f.id), "Fact removed")} />
                ))}
              </ul>
            )}
          </Card>
        </>
      )}
    </div>
  );
}
