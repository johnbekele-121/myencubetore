import { useEffect, useRef, useState, type FormEvent } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { Scenario } from "@mye/contracts";
import { Badge, Button, Chip, EmptyState, ErrorState, Spinner, useToast } from "@mye/ui";
import { api, ApiError, type Idea } from "../../api/client";
import { anchorProps } from "../../anchors";
import { IDEAS_KEY, useIdeas } from "../../state/ideas";
import { onRunStarted } from "../../state/invalidate";
import { trackRun } from "../../state/runWatcher";
import { useDraft } from "../../state/useDraft";
import { invalidate } from "../../state/useQuery";
import { COUNTRIES, countryName } from "./countries";
import "./workspace.css";

export { IDEAS_KEY };
const RAW_MIN = 10;
const RAW_MAX = 4000;
const MARKETS = ["US", "GB", "DE", "FR", "CA", "AU"] as const;
const FUNDING: Scenario["funding"][] = ["bootstrapped", "angel", "vc", "grant"];
const FUNDING_LABEL: Record<Scenario["funding"], string> = { bootstrapped: "Bootstrapped", angel: "Angel", vc: "Venture capital", grant: "Grant" };
const STAGE_LABEL: Record<Idea["stage"], string> = { dd: "Due diligence", prototype: "Prototype", plan: "Plan", launch: "Launch" };

const errorParts = (e: unknown): { message: string; details: string[] } =>
  e instanceof ApiError ? { message: e.error, details: e.messages } : { message: e instanceof Error ? e.message : "Unexpected error", details: [] };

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

  return (
    <section className="ws" aria-labelledby="page-title">
      <div className="ws-head">
        <h1 id="page-title">Workspace</h1>
        <Button variant="primary" {...anchorProps("btn", "new-idea")} aria-expanded={formOpen} onClick={() => setFormOpen((o) => !o)}>
          New idea
        </Button>
      </div>

      {formOpen ? <NewIdeaForm onCancel={() => setFormOpen(false)} /> : null}

      {ideas.loading ? (
        <div className="ws-loading" style={{ minHeight: "8rem" }}>
          <Spinner label="Loading ideas" />
        </div>
      ) : ideas.error && !sorted ? (
        <ErrorState title="Could not load ideas" {...errorParts(ideas.error).details.length ? { details: errorParts(ideas.error).details } : {}} message={errorParts(ideas.error).message} onRetry={ideas.refetch} />
      ) : sorted && sorted.length === 0 ? (
        <EmptyState title="No ideas yet" description="Describe an idea in a few sentences to start due diligence." />
      ) : sorted ? (
        <ul className="ws-list" aria-label="Ideas">
          {sorted.map((idea) => (
            <li key={idea.id}>
              <button type="button" className="ws-item" disabled={opening} onClick={() => void open(idea)}>
                <span className="ws-raw">{idea.raw}</span>
                <span className="ws-meta">
                  <Badge tone="accent">{STAGE_LABEL[idea.stage] ?? idea.stage}</Badge>
                  <span>{idea.currentVersion > 0 ? `v${idea.currentVersion}` : "no report"}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function NewIdeaForm({ onCancel }: { onCancel: () => void }) {
  const rawRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => rawRef.current?.focus(), []);
  const [raw, setRaw, clearRaw] = useDraft("workspace:new-idea");
  const [market, setMarket] = useState<string>("US");
  const [other, setOther] = useState("");
  const [funding, setFunding] = useState<Scenario["funding"]>("bootstrapped");
  const [validation, setValidation] = useState<string>("");
  const [pending, setPending] = useState(false);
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
    setPending(true);
    try {
      const idea = created ?? (await api.ideas.create({ raw: text }));
      setCreated(idea);
      invalidate(IDEAS_KEY);
      const run = await api.runs.start({ ideaId: idea.id, raw: idea.raw, scenario: { market: marketCode, funding } });
      onRunStarted(idea.id);
      trackRun(idea.id, run.runId);
      clearRaw();
      navigate(`/ideas/${encodeURIComponent(idea.id)}/desk?run=${encodeURIComponent(run.runId)}`);
    } catch (e) {
      setError(e);
      const p = errorParts(e);
      toast.push({ message: [p.message, ...p.details].join(": "), tone: "crit" });
      setPending(false);
    }
  }

  const err = error === undefined ? undefined : errorParts(error);

  return (
    <form className="ws-form" onSubmit={(e) => void submit(e)} noValidate aria-label="New idea">
      <label htmlFor="ws-raw">Your idea</label>
      <textarea
        id="ws-raw"
        ref={rawRef}
        value={created?.raw ?? raw}
        readOnly={!!created}
        maxLength={RAW_MAX}
        onChange={(e) => setRaw(e.target.value)}
        aria-invalid={validation.startsWith("Describe") || validation.startsWith("Keep") ? true : undefined}
        aria-describedby="ws-validation"
      />
      <fieldset>
        <legend>Launch market</legend>
        <div className="ws-chips">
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
          <select
            className="ws-country"
            aria-label="Country"
            value={other}
            onChange={(e) => setOther(e.target.value)}
            aria-invalid={validation.startsWith("Choose") ? true : undefined}
            {...anchorProps("scn", "market", "country")}
          >
            <option value="">Choose a country…</option>
            {COUNTRIES.map((c) => (
              <option key={c.code} value={c.code}>
                {c.name} ({c.code})
              </option>
            ))}
          </select>
        ) : null}
        {marketCode ? <p className="ws-hint">Launching in {countryName(marketCode)}.</p> : null}
      </fieldset>
      <fieldset>
        <legend>Funding</legend>
        <div className="ws-chips">
          {FUNDING.map((f) => (
            <Chip key={f} selected={funding === f} {...anchorProps("scn", "funding", f)} onClick={() => setFunding(f)}>
              {FUNDING_LABEL[f]}
            </Chip>
          ))}
        </div>
      </fieldset>
      <p id="ws-validation" className="ws-err" role={validation ? "alert" : undefined}>
        {validation}
      </p>
      {err ? <ErrorState title="Could not start the run" message={err.message} details={err.details} /> : null}
      <div className="ws-actions">
        <Button type="submit" variant="primary" loading={pending} {...anchorProps("btn", "start-run")}>
          Start due diligence
        </Button>
        <Button variant="ghost" onClick={onCancel} disabled={pending}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
