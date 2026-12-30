import { useEffect, useRef, useState, type FormEvent, type MouseEvent } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { Button, Dialog, EmptyState, ErrorState, Field, PageHeader, Skeleton, StatusDot, Table, Textarea, useToast, type TableColumn } from "@mye/ui";
import { api, ApiError, type Idea } from "../../api/client";
import { anchorProps } from "../../anchors";
import { IDEAS_KEY, useIdeas } from "../../state/ideas";
import { keys } from "../../state/invalidate";
import { useDraft } from "../../state/useDraft";
import { invalidate, useQuery } from "../../state/useQuery";
import { ideaTitle, isDraftIdea } from "../../lib/idea";
import { IdeaPanel } from "./IdeaPanel";
import { isRescoreRunId } from "../desk/RescoreRows";
import { exactTime, relativeTime } from "../../lib/time";
import "./workspace.css";

export { IDEAS_KEY };
const RAW_MIN = 10;
const RAW_MAX = 4000;
const STAGE_LABEL: Record<Idea["stage"], string> = { dd: "Due diligence", prototype: "Prototype", plan: "Plan", launch: "Launch" };
const STAGE_TONE: Record<Idea["stage"], "accent" | "good"> = { dd: "accent", prototype: "accent", plan: "accent", launch: "good" };
const RUN_LABEL = { queued: "Queued", running: "Running", done: "Done", error: "Failed" } as const;
const RUN_TONE = { queued: "neutral", running: "accent", done: "good", error: "crit" } as const;

const errorParts = (e: unknown): { message: string; details: string[] } =>
  e instanceof ApiError ? { message: e.error, details: e.messages } : { message: e instanceof Error ? e.message : "Unexpected error", details: [] };

type Run = Awaited<ReturnType<typeof api.runs.list>>[number];
const newestRun = (runs: Run[] | undefined): Run | undefined => (runs?.length ? [...runs].sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0))[0] : undefined);

/** Newest run of an idea. Shares the `runs:<id>` cache entry with the rest of the app. */
function useLatestRun(ideaId: string) {
  const q = useQuery(keys.runs(ideaId), (signal) => api.runs.list(ideaId, { signal }));
  const latest = newestRun(q.data);
  // a re-score run is not due diligence: the run cell must not report its state as the idea's
  const latestPipeline = latest && isRescoreRunId(latest.runId) ? newestRun(q.data?.filter((r) => !isRescoreRunId(r.runId))) : latest;
  return { latest, latestPipeline, loading: q.loading };
}

function RunCell({ idea }: { idea: Idea }) {
  const { latestPipeline: latest, loading } = useLatestRun(idea.id);
  if (loading) return <Skeleton width="4rem" />;
  if (!latest) return isDraftIdea(idea) ? <StatusDot tone="warn">Draft</StatusDot> : <span className="ws-dim">No runs</span>;
  return (
    <StatusDot tone={RUN_TONE[latest.state]} pulse={latest.state === "running"}>
      {RUN_LABEL[latest.state]}
    </StatusDot>
  );
}

/** "Continue brief" for an idea whose brief is not finished and that never ran. */
function BriefAction({ idea }: { idea: Idea }) {
  const { latest, loading } = useLatestRun(idea.id);
  const navigate = useNavigate();
  if (loading || latest || !isDraftIdea(idea)) return null;
  return (
    <Button size="sm" className="ws-details" aria-label={`Continue brief of ${ideaTitle(idea, 80)}`} onClick={() => navigate(`/ideas/${encodeURIComponent(idea.id)}/brief`)} {...anchorProps("btn", "open-brief", idea.id)}>
      Continue brief
    </Button>
  );
}

function UpdatedCell({ idea }: { idea: Idea }) {
  const { latest } = useLatestRun(idea.id);
  const at = latest ? (latest.endedAt ?? latest.startedAt) : idea.createdAt;
  return <time dateTime={at} title={exactTime(at)}>{relativeTime(at)}</time>;
}

export default function WorkspacePage() {
  const ideas = useIdeas();
  const { search } = useLocation();
  const [formOpen, setFormOpen] = useState(() => new URLSearchParams(search).get("new") === "1");
  // the shell's "New idea" menu item navigates to /?new=1
  useEffect(() => {
    if (new URLSearchParams(search).get("new") === "1") setFormOpen(true);
  }, [search]);
  const [opening, setOpening] = useState(false);
  const openingRef = useRef(false);
  const ctlRef = useRef<AbortController | null>(null);
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const selectedId = params.get("idea") ?? "";
  const setSelected = (id: string) =>
    setParams((p) => {
      const n = new URLSearchParams(p);
      if (id) n.set("idea", id);
      else n.delete("idea");
      return n;
    }, { replace: true });

  useEffect(() => () => ctlRef.current?.abort(), []);

  const sorted = ideas.data ? [...ideas.data].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0)) : undefined;

  async function open(idea: Idea) {
    if (openingRef.current) return;
    openingRef.current = true;
    setOpening(true);
    const ctl = new AbortController();
    ctlRef.current = ctl;
    // an unfinished brief that never ran opens the brief; a due-diligence run in flight opens the desk (a re-score does not)
    let target = isDraftIdea(idea) ? `/ideas/${encodeURIComponent(idea.id)}/brief` : `/ideas/${encodeURIComponent(idea.id)}/report`;
    try {
      const runs = await api.runs.list(idea.id, { signal: ctl.signal });
      const active = runs.find((r) => !isRescoreRunId(r.runId) && (r.state === "queued" || r.state === "running"));
      if (!active && isDraftIdea(idea) && runs.length > 0) target = `/ideas/${encodeURIComponent(idea.id)}/report`;
      if (active) target = `/ideas/${encodeURIComponent(idea.id)}/desk?run=${encodeURIComponent(active.runId)}`;
    } catch {
      /* fall through to the report */
    }
    if (ctl.signal.aborted) return; // unmounted
    navigate(target);
  }

  const columns: TableColumn<Idea>[] = [
    {
      id: "title",
      header: "Idea",
      rowHeader: true,
      cell: (idea) => (
        <>
          <button type="button" className="ws-open" data-open disabled={opening} onClick={() => void open(idea)}>
            {ideaTitle(idea, 80)}
          </button>
          <Button size="sm" variant="ghost" className="ws-details" aria-label={`Details of ${ideaTitle(idea, 80)}`} aria-pressed={selectedId === idea.id} onClick={() => setSelected(selectedId === idea.id ? "" : idea.id)} {...anchorProps("btn", "show-idea", idea.id)}>
            Details
          </Button>
          <BriefAction idea={idea} />
          <span className="ws-meta">
            {idea.currentVersion > 0 ? `v${idea.currentVersion}` : "No report"} · <UpdatedCell idea={idea} />
          </span>
        </>
      ),
    },
    { id: "stage", header: "Stage", width: "10rem", cell: (idea) => <StatusDot tone={STAGE_TONE[idea.stage] ?? "neutral"}>{STAGE_LABEL[idea.stage] ?? idea.stage}</StatusDot> },
    { id: "version", header: "Version", numeric: true, width: "6rem", cell: (idea) => (idea.currentVersion > 0 ? `v${idea.currentVersion}` : <span className="ws-dim">no report</span>) },
    { id: "run", header: "Latest run", width: "8rem", cell: (idea) => <RunCell idea={idea} /> },
    { id: "updated", header: "Updated", width: "8rem", cell: (idea) => <UpdatedCell idea={idea} /> },
  ];

  // The whole row opens the idea; the title button stays the keyboard and screen reader target.
  const onRowClick = (ev: MouseEvent<HTMLTableRowElement>) => {
    const t = ev.target as HTMLElement;
    if (t.closest("button, a")) return;
    ev.currentTarget.querySelector<HTMLButtonElement>("button[data-open]")?.click();
  };

  return (
    <section className="ws" aria-label="Workspace">
      <PageHeader
        title="Workspace"
        description="Each idea goes through due diligence, prototype, plan and launch."
        actions={
          <Button variant="primary" {...anchorProps("btn", "new-idea")} aria-expanded={formOpen} onClick={() => setFormOpen(true)}>
            New idea
          </Button>
        }
      />

      <NewIdeaDialog open={formOpen} onClose={() => setFormOpen(false)} />

      {sorted?.find((i) => i.id === selectedId) ? <IdeaPanel idea={sorted.find((i) => i.id === selectedId) as Idea} /> : null}

      {ideas.loading ? (
        <div className="ws-loading" aria-busy="true" aria-label="Loading ideas">
          <Skeleton lines={4} />
        </div>
      ) : ideas.error && !sorted ? (
        <ErrorState title="Could not load ideas" {...errorParts(ideas.error).details.length ? { details: errorParts(ideas.error).details } : {}} message={errorParts(ideas.error).message} onRetry={ideas.refetch} />
      ) : sorted && sorted.length === 0 ? (
        <EmptyState
          title="No ideas yet"
          description="Describe an idea in a few sentences and personas will assess it, then you can build a prototype and a plan."
          action={
            <Button variant="primary" onClick={() => setFormOpen(true)}>
              New idea
            </Button>
          }
        />
      ) : sorted ? (
        <div className="ws-table">
          <Table label="Ideas" columns={columns} rows={sorted} rowKey={(i) => i.id} stack rowProps={() => ({ onClick: onRowClick })} />
        </div>
      ) : null}
    </section>
  );
}

const FORM_ID = "ws-new-idea";

function NewIdeaDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [pending, setPending] = useState(false);
  return (
    <Dialog
      open={open}
      onClose={pending ? () => undefined : onClose}
      dismissOnBackdrop={false}
      title="New idea"
      description="A few sentences are enough. Next you answer a few short questions to complete the brief."
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={pending}>
            Cancel
          </Button>
          <Button type="submit" form={FORM_ID} variant="primary" loading={pending} {...anchorProps("btn", "create-idea")}>
            {pending ? "Saving your idea…" : "Continue"}
          </Button>
        </>
      }
    >
      <NewIdeaForm onPending={setPending} />
    </Dialog>
  );
}

function NewIdeaForm({ onPending }: { onPending: (p: boolean) => void }) {
  const [raw, setRaw, clearRaw] = useDraft("workspace:new-idea");
  const [validation, setValidation] = useState<string>("");
  const [pending, setPendingState] = useState(false);
  const setBusy = (p: boolean) => {
    setPendingState(p);
    onPending(p);
  };
  const [error, setError] = useState<unknown>(undefined);
  // Once the idea exists, a retry must only continue (creating again would duplicate it).
  const [created, setCreated] = useState<Idea | undefined>(undefined);
  const navigate = useNavigate();
  const toast = useToast();

  async function submit(ev: FormEvent) {
    ev.preventDefault();
    if (pending) return;
    const text = (created?.raw ?? raw).trim();
    if (text.length < RAW_MIN) return setValidation(`Describe the idea in at least ${RAW_MIN} characters.`);
    if (text.length > RAW_MAX) return setValidation(`Keep the idea under ${RAW_MAX} characters.`);
    setValidation("");
    setError(undefined);
    setBusy(true);
    try {
      const idea = created ?? (await api.ideas.create({ raw: text }));
      setCreated(idea);
      invalidate(IDEAS_KEY);
      clearRaw();
      navigate(`/ideas/${encodeURIComponent(idea.id)}/brief`);
    } catch (e) {
      setError(e);
      const p = errorParts(e);
      toast.push({ message: [p.message, ...p.details].join(": "), tone: "crit" });
      setBusy(false);
    }
  }

  const err = error === undefined ? undefined : errorParts(error);

  return (
    <form id={FORM_ID} className="ws-form" onSubmit={(e) => void submit(e)} noValidate aria-label="New idea">
      <Field label="Your idea" hint={`${RAW_MIN} to ${RAW_MAX} characters.`} {...(validation ? { error: validation } : {})}>
        <Textarea data-autofocus rows={5} value={created?.raw ?? raw} readOnly={!!created} maxLength={RAW_MAX} onChange={(e) => setRaw(e.target.value)} />
      </Field>
      {err ? <ErrorState title="Could not save the idea" message={err.message} details={err.details} /> : null}
    </form>
  );
}
