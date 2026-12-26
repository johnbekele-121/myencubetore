import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Banner, Button, ConfirmDialog, EmptyState, ErrorState, Skeleton, StatusDot, Table, useToast, type TableColumn } from "@mye/ui";
import { anchorProps } from "../../anchors";
import type { Api, ProfileDocument, ProfileDocumentList, ProfileDocumentStatus } from "../../api/client";
import { dropQuery, invalidate, invalidatePrefix, useQuery } from "../../state/useQuery";
import { KEYS, ProblemView } from "./common";
import { profileProblem } from "./errors";
import { droppedSummary } from "./dropped";
import { exactTime, relativeTime } from "../../lib/time";

export const POLL_MS = 1500;

const TONE: Record<ProfileDocumentStatus, "neutral" | "warn" | "good" | "crit"> = { queued: "neutral", processing: "warn", done: "good", failed: "crit" };
const isActive = (d: ProfileDocument): boolean => d.status === "queued" || d.status === "processing";

export function formatWhen(iso: string): string {
  const t = new Date(iso);
  return Number.isNaN(t.getTime()) ? "unknown time" : t.toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
}

function DocumentText({ api, id }: { api: Api; id: string }) {
  const q = useQuery(KEYS.document(id), (signal) => api.profile.document(id, { signal }));
  if (q.loading) return <Skeleton lines={3} />;
  if (!q.data) return <ErrorState title="Could not load the text" message={profileProblem(q.error).detail} onRetry={q.refetch} />;
  // plain text only: React escapes it, and whitespace is preserved by CSS
  return q.data.text ? <pre className="pf-doc-text">{q.data.text}</pre> : <p className="pf-muted">No text was kept.</p>;
}

/** Saved imports. Loaded from the server, so it survives a reload; polls while anything is queued or processing. */
export function DocumentsSection({ api }: { api: Api }) {
  const toast = useToast();
  const q = useQuery<ProfileDocumentList>(KEYS.documents, (signal) => api.profile.documents({ signal }));
  const [problem, setProblem] = useState<unknown>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<ProfileDocument | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [params] = useSearchParams();
  const questionsHref = (() => {
    const next = new URLSearchParams(params);
    next.set("tab", "questions");
    next.delete("question");
    return `?${next.toString()}`;
  })();
  // set when an import finishes and raised questions; cleared by the builder
  const [raised, setRaised] = useState(0);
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
    let newQuestions = 0;
    if (prev) {
      for (const d of list) {
        const before = prev.get(d.id);
        if (d.status === "done" && before !== "done") {
          finished = true;
          newQuestions += d.questions ?? 0;
        }
      }
      if (hadActive.current && !list.some(isActive)) finished = true;
    }
    // prune ids that are gone
    seen.current = new Map(list.map((d) => [d.id, d.status]));
    hadActive.current = list.some(isActive);
    if (finished) {
      invalidate(KEYS.facts);
      invalidatePrefix("profile:questions");
    }
    if (newQuestions > 0) setRaised((n) => n + newQuestions);
  }, [q.data]);

  async function act(doc: ProfileDocument, fn: () => Promise<unknown>, done: string, removes = false) {
    setBusyId(doc.id);
    setProblem(null);
    try {
      await fn();
      toast.push({ message: done, tone: "good" });
      invalidatePrefix("profile:");
      if (removes) {
        dropQuery(KEYS.document(doc.id));
        setOpenId((o) => (o === doc.id ? null : o));
      }
      q.refetch();
    } catch (e) {
      setProblem(e);
      invalidate(KEYS.documents);
    } finally {
      setBusyId(null);
      setDeleting(null);
    }
  }

  const label = (d: ProfileDocument) => `${d.source} (${formatWhen(d.createdAt)})`;
  const columns: TableColumn<ProfileDocument>[] = [
    { id: "source", header: "Source", rowHeader: true, cell: (d) => d.source },
    { id: "status", header: "Status", cell: (d) => <StatusDot tone={TONE[d.status]} pulse={isActive(d)}>{d.status}</StatusDot> },
    { id: "when", header: "Imported", cell: (d) => <span title={formatWhen(d.createdAt)}>{relativeTime(d.createdAt)}<span className="sr-only"> {exactTime(d.createdAt)}</span></span> },
    {
      id: "detail",
      header: "What happened",
      cell: (d) => (
        <span className="pf-text">
          <span>
            {d.kept} {d.kept === 1 ? "sentence" : "sentences"} kept. {droppedSummary(d.dropped)}
            {d.status === "done" ? ` ${d.facts} ${d.facts === 1 ? "fact" : "facts"} proposed.` : ""}
          </span>
          {(d.questions ?? 0) > 0 ? (
            <Link className="pf-qlink" to={questionsHref}>
              {d.questions} {d.questions === 1 ? "question" : "questions"}
            </Link>
          ) : null}
          {d.status === "failed" ? <span className="pf-err" role="alert">{d.error?.message ?? "Processing failed."}</span> : null}
        </span>
      ),
    },
    {
      id: "actions",
      header: "Actions",
      cell: (d) => (
        <span className="pf-actions">
          <Button size="sm" variant="ghost" aria-expanded={openId === d.id} aria-label={`${openId === d.id ? "Hide" : "Show"} text: ${label(d)}`} onClick={() => setOpenId((o) => (o === d.id ? null : d.id))} {...anchorProps("btn", "show-document", d.id)}>
            {openId === d.id ? "Hide text" : "Show text"}
          </Button>
          {d.status === "failed" ? (
            <Button size="sm" variant="primary" disabled={busyId === d.id} aria-label={`Retry: ${label(d)}`} onClick={() => void act(d, () => api.profile.retryDocument(d.id), "Retrying in the background")} {...anchorProps("btn", "retry-document", d.id)}>
              Retry
            </Button>
          ) : null}
          {d.status === "done" || d.status === "failed" ? (
            <Button size="sm" variant="ghost" disabled={busyId === d.id} aria-label={`Delete: ${label(d)}`} onClick={() => setDeleting(d)} {...anchorProps("btn", "delete-document", d.id)}>
              Delete
            </Button>
          ) : null}
        </span>
      ),
    },
  ];
  const opened = docs.find((d) => d.id === openId);

  return (
    <section className="pf-block" aria-label="Documents section">
      <h3>Documents</h3>
      <p className="pf-muted">Imported text is saved first and processed in the background. Only the kept sentences are stored.</p>
      {problem ? <ProblemView error={problem} /> : null}
      {raised > 0 ? (
        <Banner tone="info" action={<Button size="sm" variant="ghost" onClick={() => setRaised(0)}>Dismiss</Button>}>
          The import finished with {raised} {raised === 1 ? "question" : "questions"} for you.{" "}
          <Link className="pf-qlink" to={questionsHref}>
            Go to Needs your input
          </Link>
        </Banner>
      ) : null}
      {q.loading ? (
        <Skeleton lines={3} />
      ) : !q.data ? (
        <ErrorState title="Could not load documents" message={profileProblem(q.error).detail} onRetry={q.refetch} />
      ) : docs.length === 0 ? (
        <EmptyState title="No documents yet" description="Imported text appears here with its processing status." />
      ) : (
        <Table columns={columns} rows={docs} rowKey={(d) => d.id} label="Documents" isSelected={(d) => d.id === openId} />
      )}
      {opened ? (
        <div className="pf-panel" role="region" aria-label="Document text">
          <h4>Kept text from {opened.source}</h4>
          <DocumentText api={api} id={opened.id} />
        </div>
      ) : null}
      <ConfirmDialog
        open={deleting !== null}
        title="Delete this document?"
        description="The saved text is removed. Facts already extracted from it stay in your profile. This cannot be undone."
        confirmLabel="Delete document"
        tone="danger"
        busy={busyId !== null}
        onConfirm={() => deleting && void act(deleting, () => api.profile.deleteDocument(deleting.id), "Document deleted", true)}
        onCancel={() => setDeleting(null)}
      />
    </section>
  );
}
