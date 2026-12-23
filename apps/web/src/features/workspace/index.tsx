import { useEffect, useRef, useState, type FormEvent, type MouseEvent } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import type { Scenario } from "@mye/contracts";
import { Button, Chip, Dialog, EmptyState, ErrorState, Field, PageHeader, Select, Skeleton, StatusDot, Table, Textarea, useToast, type TableColumn } from "@mye/ui";
import { api, ApiError, type Idea } from "../../api/client";
import { anchorProps } from "../../anchors";
import { IDEAS_KEY, useIdeas } from "../../state/ideas";
import { keys, onRunStarted } from "../../state/invalidate";
import { trackRun } from "../../state/runWatcher";
import { useDraft } from "../../state/useDraft";
import { invalidate, useQuery } from "../../state/useQuery";
import { ideaTitle } from "../../lib/idea";
import { IdeaPanel } from "./IdeaPanel";
import { COUNTRIES, countryName } from "./countries";
import { exactTime, relativeTime } from "../../lib/time";
import "./workspace.css";

export { IDEAS_KEY };
const RAW_MIN = 10;
const RAW_MAX = 4000;
const MARKETS = ["US", "GB", "DE", "FR", "CA", "AU"] as const;
const FUNDING: Scenario["funding"][] = ["bootstrapped", "angel", "vc", "grant"];
const FUNDING_LABEL: Record<Scenario["funding"], string> = { bootstrapped: "Bootstrapped", angel: "Angel", vc: "Venture capital", grant: "Grant" };
const STAGE_LABEL: Record<Idea["stage"], string> = { dd: "Due diligence", prototype: "Prototype", plan: "Plan", launch: "Launch" };
const STAGE_TONE: Record<Idea["stage"], "accent" | "good"> = { dd: "accent", prototype: "accent", plan: "accent", launch: "good" };
const RUN_LABEL = { queued: "Queued", running: "Running", done: "Done", error: "Failed" } as const;
const RUN_TONE = { queued: "neutral", running: "accent", done: "good", error: "crit" } as const;

const errorParts = (e: unknown): { message: string; details: string[] } =>
  e instanceof ApiError ? { message: e.error, details: e.messages } : { message: e instanceof Error ? e.message : "Unexpected error", details: [] };

/** Newest run of an idea. Shares the `runs:<id>` cache entry with the rest of the app. */
function useLatestRun(ideaId: string) {
  const q = useQuery(keys.runs(ideaId), (signal) => api.runs.list(ideaId, { signal }));
  const latest = q.data?.length ? [...q.data].sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0))[0] : undefined;
  return { latest, loading: q.loading };
}

function RunCell({ ideaId }: { ideaId: string }) {
  const { latest, loading } = useLatestRun(ideaId);
  if (loading) return <Skeleton width="4rem" />;
  if (!latest) return <span className="ws-dim">No runs</span>;
  return (
    <StatusDot tone={RUN_TONE[latest.state]} pulse={latest.state === "running"}>
      {RUN_LABEL[latest.state]}
    </StatusDot>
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
    let target = `/ideas/${encodeURIComponent(idea.id)}/report`;
    try {
      const runs = await api.runs.list(idea.id, { signal: ctl.signal });
      const active = runs.find((r) => r.state === "queued" || r.state === "running");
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
          <span className="ws-meta">
            {idea.currentVersion > 0 ? `v${idea.currentVersion}` : "No report"} · <UpdatedCell idea={idea} />
          </span>
        </>
      ),
    },
    { id: "stage", header: "Stage", width: "10rem", cell: (idea) => <StatusDot tone={STAGE_TONE[idea.stage] ?? "neutral"}>{STAGE_LABEL[idea.stage] ?? idea.stage}</StatusDot> },
    { id: "version", header: "Version", numeric: true, width: "6rem", cell: (idea) => (idea.currentVersion > 0 ? `v${idea.currentVersion}` : <span className="ws-dim">no report</span>) },
    { id: "run", header: "Latest run", width: "8rem", cell: (idea) => <RunCell ideaId={idea.id} /> },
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
type Phase = "" | "reading" | "starting";

function NewIdeaDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [phase, setPhase] = useState<Phase>("");
  const pending = phase !== "";
  return (
    <Dialog
      open={open}
      onClose={pending ? () => undefined : onClose}
      dismissOnBackdrop={false}
      title="New idea"
      description="A few sentences are enough. You can refine the report afterwards."
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={pending}>
            Cancel
          </Button>
          <Button type="submit" form={FORM_ID} variant="primary" loading={pending} {...anchorProps("btn", "start-run")}>
            {phase === "reading" ? "Reading your idea…" : phase === "starting" ? "Starting the run…" : "Start due diligence"}
          </Button>
        </>
      }
    >
      <NewIdeaForm onPhase={setPhase} />
    </Dialog>
  );
}

function NewIdeaForm({ onPhase }: { onPhase: (p: Phase) => void }) {
  const [raw, setRaw, clearRaw] = useDraft("workspace:new-idea");
  const [market, setMarket] = useState<string>("US");
  const [other, setOther] = useState("");
  const [funding, setFunding] = useState<Scenario["funding"]>("bootstrapped");
  const [validation, setValidation] = useState<string>("");
  const [pending, setPendingState] = useState(false);
  const setPhase = (p: Phase) => {
    setPendingState(p !== "");
    onPhase(p);
  };
  const [error, setError] = useState<unknown>(undefined);
  // Once the idea exists, a retry must only start the run (re-creating would 409).
  const [created, setCreated] = useState<Idea | undefined>(undefined);
  const navigate = useNavigate();
  const toast = useToast();

  const usingOther = !(MARKETS as readonly string[]).includes(market);
  const marketCode = usingOther ? other : market;

  async function submit(ev: FormEvent) {
    ev.preventDefault();
    if (pending) return;
    const text = (created?.raw ?? raw).trim();
    if (text.length < RAW_MIN) return setValidation(`Describe the idea in at least ${RAW_MIN} characters.`);
    if (text.length > RAW_MAX) return setValidation(`Keep the idea under ${RAW_MAX} characters.`);
    if (!/^[A-Z]{2}$/.test(marketCode)) return setValidation("Choose a launch market country.");
    setValidation("");
    setError(undefined);
    setPhase(created ? "starting" : "reading");
    try {
      const idea = created ?? (await api.ideas.create({ raw: text }));
      setCreated(idea);
      invalidate(IDEAS_KEY);
      setPhase("starting");
      const run = await api.runs.start({ ideaId: idea.id, raw: idea.raw, scenario: { market: marketCode, funding } });
      onRunStarted(idea.id);
      trackRun(idea.id, run.runId);
      clearRaw();
      navigate(`/ideas/${encodeURIComponent(idea.id)}/desk?run=${encodeURIComponent(run.runId)}`);
    } catch (e) {
      setError(e);
      const p = errorParts(e);
      toast.push({ message: [p.message, ...p.details].join(": "), tone: "crit" });
      setPhase("");
    }
  }

  const err = error === undefined ? undefined : errorParts(error);
  const rawInvalid = validation.startsWith("Describe") || validation.startsWith("Keep");
  const marketInvalid = validation.startsWith("Choose");

  return (
    <form id={FORM_ID} className="ws-form" onSubmit={(e) => void submit(e)} noValidate aria-label="New idea">
      <Field label="Your idea" hint={`${RAW_MIN} to ${RAW_MAX} characters.`} {...(rawInvalid ? { error: validation } : {})}>
        <Textarea
          data-autofocus
          rows={5}
          value={created?.raw ?? raw}
          readOnly={!!created}
          maxLength={RAW_MAX}
          onChange={(e) => setRaw(e.target.value)}
        />
      </Field>
      <fieldset className="ws-group">
        <legend>Launch market</legend>
        <div className="ws-seg">
          {MARKETS.map((cc) => (
            <Chip key={cc} selected={market === cc} {...anchorProps("scn", `market`, cc)} onClick={() => setMarket(cc)}>
              {cc}
            </Chip>
          ))}
          <Chip selected={usingOther} onClick={() => setMarket("other")} {...anchorProps("scn", "market", "other")}>
            Other
          </Chip>
        </div>
        {usingOther ? (
          <Field label="Country" {...(marketInvalid ? { error: validation } : {})}>
            <Select value={other} onChange={(e) => setOther(e.target.value)} {...anchorProps("scn", "market", "country")}>
              <option value="">Choose a country…</option>
              {COUNTRIES.map((c) => (
                <option key={c.code} value={c.code}>
                  {c.name} ({c.code})
                </option>
              ))}
            </Select>
          </Field>
        ) : null}
        {marketCode ? <p className="ws-hint">Launching in {countryName(marketCode)}.</p> : null}
      </fieldset>
      <fieldset className="ws-group">
        <legend>Funding</legend>
        <div className="ws-seg">
          {FUNDING.map((f) => (
            <Chip key={f} selected={funding === f} {...anchorProps("scn", "funding", f)} onClick={() => setFunding(f)}>
              {FUNDING_LABEL[f]}
            </Chip>
          ))}
        </div>
      </fieldset>
      {err ? <ErrorState title="Could not start the run" message={err.message} details={err.details} /> : null}
    </form>
  );
}
