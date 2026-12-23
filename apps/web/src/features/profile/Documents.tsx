import { useEffect, useRef, useState } from "react";
import { Badge, Button, Card, EmptyState, ErrorState, Spinner, useToast } from "@mye/ui";
import { anchorProps } from "../../anchors";
import type { Api, ProfileDocument, ProfileDocumentList, ProfileDocumentStatus } from "../../api/client";
import { dropQuery, invalidate, invalidatePrefix, useQuery } from "../../state/useQuery";
import { KEYS, ProblemView } from "./common";
import { profileProblem } from "./errors";
import { droppedSummary } from "./dropped";

export const POLL_MS = 1500;

const TONE: Record<ProfileDocumentStatus, "neutral" | "warn" | "good" | "crit"> = { queued: "neutral", processing: "warn", done: "good", failed: "crit" };
const isActive = (d: ProfileDocument): boolean => d.status === "queued" || d.status === "processing";

export function formatWhen(iso: string): string {
  const t = new Date(iso);
  return Number.isNaN(t.getTime()) ? "unknown time" : t.toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
}

function DocumentText({ api, id }: { api: Api; id: string }) {
  const q = useQuery(KEYS.document(id), (signal) => api.profile.document(id, { signal }));
  if (q.loading) return <Spinner label="Loading text" />;
  if (!q.data) return <ErrorState title="Could not load the text" message={profileProblem(q.error).detail} onRetry={q.refetch} />;
  // plain text only: React escapes it, and whitespace is preserved by CSS
  return q.data.text ? <pre className="pf-doc-text">{q.data.text}</pre> : <p className="muted">No text was kept.</p>;
}

function DocumentRow({ api, doc, onChanged, onProblem }: { api: Api; doc: ProfileDocument; onChanged: () => void; onProblem: (e: unknown) => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);

  async function act(fn: () => Promise<unknown>, done: string, removes = false) {
    setBusy(true);
    onProblem(null);
    try {
      await fn();
      toast.push({ message: done, tone: "good" });
      invalidatePrefix("profile:");
      if (removes) dropQuery(KEYS.document(doc.id));
      onChanged();
    } catch (e) {
      onProblem(e);
      invalidate(KEYS.documents);
    } finally {
      setBusy(false);
    }
  }

  const label = `${doc.source} (${formatWhen(doc.createdAt)})`;
  return (
    <li className="pf-doc" data-status={doc.status}>
      <div className="row between">
        <div className="row">
          <strong>{doc.source}</strong>
          <Badge tone={TONE[doc.status]} live={isActive(doc)}>
            {doc.status}
          </Badge>
        </div>
        <span className="muted">{formatWhen(doc.createdAt)}</span>
      </div>
      <p className="muted">
        {doc.kept} {doc.kept === 1 ? "sentence" : "sentences"} kept. {droppedSummary(doc.dropped)}
        {doc.status === "done" ? ` ${doc.facts} ${doc.facts === 1 ? "fact" : "facts"} proposed.` : ""}
      </p>
      {doc.status === "failed" ? <p className="err" role="alert">{doc.error?.message ?? "Processing failed."}</p> : null}
      <div className="row">
        <Button size="sm" variant="ghost" aria-expanded={open} aria-label={`${open ? "Hide" : "Show"} text: ${label}`} onClick={() => setOpen((o) => !o)} {...anchorProps("btn", "show-document", doc.id)}>
          {open ? "Hide text" : "Show text"}
        </Button>
        {doc.status === "failed" ? (
          <Button size="sm" variant="primary" disabled={busy} aria-label={`Retry: ${label}`} onClick={() => void act(() => api.profile.retryDocument(doc.id), "Retrying in the background")} {...anchorProps("btn", "retry-document", doc.id)}>
            Retry
          </Button>
        ) : null}
        {doc.status === "done" || doc.status === "failed" ? (
          <Button size="sm" variant="ghost" disabled={busy} aria-label={`Delete: ${label}`} onClick={() => void act(() => api.profile.deleteDocument(doc.id), "Document deleted", true)} {...anchorProps("btn", "delete-document", doc.id)}>
            Delete
          </Button>
        ) : null}
      </div>
      {open ? <DocumentText api={api} id={doc.id} /> : null}
    </li>
  );
}

/** Saved imports. Loaded from the server, so it survives a reload; polls while anything is queued or processing. */
export function DocumentsSection({ api }: { api: Api }) {
  const q = useQuery<ProfileDocumentList>(KEYS.documents, (signal) => api.profile.documents({ signal }));
  const [problem, setProblem] = useState<unknown>(null);
  const docs = q.data?.documents ?? [];
  const active = docs.some(isActive);

  // poll only while something is pending; the interval is cleared on unmount
  const refetch = useRef(q.refetch);
  refetch.current = q.refetch;
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => refetch.current(), POLL_MS);
    return () => clearInterval(t);
  }, [active]);

  // New facts may be waiting for review when: a document moves into done, a document first appears (after the
  // initial load) already done, or the set of active documents empties. Handles processing that ends between polls.
  const seen = useRef<Map<string, ProfileDocumentStatus> | null>(null);
  const hadActive = useRef(false);
  useEffect(() => {
    if (!q.data) return;
    const list = q.data.documents;
    const prev = seen.current;
    let finished = false;
    if (prev) {
      for (const d of list) {
        const before = prev.get(d.id);
        if (d.status === "done" && before !== "done") finished = true;
      }
      if (hadActive.current && !list.some(isActive)) finished = true;
    }
    // prune ids that are gone
    seen.current = new Map(list.map((d) => [d.id, d.status]));
    hadActive.current = list.some(isActive);
    if (finished) invalidate(KEYS.facts);
  }, [q.data]);

  return (
    <Card>
      <h3>Documents</h3>
      <p className="muted">Imported text is saved first and processed in the background. Only the kept sentences are stored.</p>
      {problem ? <ProblemView error={problem} /> : null}
      {q.loading ? (
        <Spinner label="Loading documents" />
      ) : !q.data ? (
        <ErrorState title="Could not load documents" message={profileProblem(q.error).detail} onRetry={q.refetch} />
      ) : docs.length === 0 ? (
        <EmptyState title="No documents yet" description="Imported text appears here with its processing status." />
      ) : (
        <ul className="plain pf-docs" aria-label="Documents">
          {docs.map((d) => (
            <DocumentRow key={d.id} api={api} doc={d} onChanged={q.refetch} onProblem={setProblem} />
          ))}
        </ul>
      )}
    </Card>
  );
}
