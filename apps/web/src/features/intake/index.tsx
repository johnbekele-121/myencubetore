import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { Banner, Button, ConfirmDialog, ErrorState, PageHeader, Skeleton, Spinner, useToast } from "@mye/ui";
import {
  api,
  ApiError,
  type IntakeAnswerRequest,
  type IntakeQuestion as QuestionData,
  type IntakeState,
  type PartialScenario,
} from "../../api/client";
import { anchorProps } from "../../anchors";
import { keys, onIntakeChanged, onRunStarted } from "../../state/invalidate";
import { trackRun } from "../../state/runWatcher";
import { useDraft } from "../../state/useDraft";
import { useQuery } from "../../state/useQuery";
import { BriefSummary } from "./BriefSummary";
import { IntakeQuestion } from "./IntakeQuestion";
import {
  answeredOf,
  canSkipRest,
  EMPTY_DRAFT,
  failureOf,
  filledCount,
  fromAnswer,
  isComplete,
  parseDrafts,
  pendingOf,
  stringifyDrafts,
  toAnswer,
  type Draft,
  type Drafts,
  draftKey,
  type Failure,
} from "./model";
import "./intake.css";

/** Wait between reads while the server still runs a turn (409). Tests shorten it. */
export const timing = { conflictPollMs: 1500, conflictPolls: 20 };

type Phase = "loading" | "thinking" | "idle";
interface Problem extends Failure {
  retry: () => void;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** /ideas/:ideaId/brief: the guided intake as a short conversation. Resumes from the server's state on every load. */
export default function BriefPage() {
  const { ideaId } = useParams();
  return ideaId ? <Brief key={ideaId} ideaId={ideaId} /> : null;
}

function Brief({ ideaId }: { ideaId: string }) {
  const navigate = useNavigate();
  const toast = useToast();
  const idea = useQuery(keys.idea(ideaId), (signal) => api.ideas.get(ideaId, { signal }));
  const [state, setState] = useState<IntakeState | undefined>(undefined);
  const [phase, setPhase] = useState<Phase>("loading");
  const [problem, setProblem] = useState<Problem | undefined>(undefined);
  const [storedDrafts, storeDrafts] = useDraft(`intake:${ideaId}`);
  const drafts = useMemo(() => parseDrafts(storedDrafts), [storedDrafts]);
  const [editing, setEditing] = useState<{ id: string; draft: Draft } | undefined>(undefined);
  const [announce, setAnnounce] = useState("");
  const [confirmRestart, setConfirmRestart] = useState(false);
  const [savingScenario, setSavingScenario] = useState(false);
  const [starting, setStarting] = useState(false);

  const alive = useRef(true);
  const resumed = useRef(false);
  const focusNext = useRef(true);
  const cards = useRef(new Map<string, HTMLElement>());
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const setDrafts = useCallback((next: Drafts) => storeDrafts(stringifyDrafts(next)), [storeDrafts]);

  /** Take the server's state as truth: keep drafts only for questions that are still open. */
  const apply = useCallback(
    (next: IntakeState) => {
      setState(next);
      const pend = pendingOf(next);
      const open = new Set(pend.map((x) => draftKey(x.question)));
      const kept = Object.fromEntries(Object.entries(draftsRef.current).filter(([id]) => open.has(id)));
      if (Object.keys(kept).length !== Object.keys(draftsRef.current).length) setDrafts(kept);
      onIntakeChanged(ideaId);
      const lead = next.status === "unclear" && next.note ? `${next.note} ` : "";
      setAnnounce(
        next.status === "ready"
          ? "The brief is ready."
          : pend.length
            ? `${lead}${pend.length === 1 ? "New question" : `${pend.length} new questions`}: ${pend.map((x) => x.question.text).join(" ")}`
            : "",
      );
    },
    [ideaId, setDrafts],
  );

  /** The server is already running a turn: read until it has produced questions or a final status. */
  const settle = useCallback(async () => {
    for (let i = 0; i < timing.conflictPolls && alive.current; i++) {
      await sleep(timing.conflictPollMs);
      if (!alive.current) return;
      const s = await api.intake.get(ideaId);
      if (!alive.current) return;
      if (s.status === "ready" || s.status === "unclear" || pendingOf(s).length > 0) return apply(s);
    }
    throw new ApiError(504, "turn still running");
  }, [ideaId, apply]);

  const post = useCallback(
    async (body: IntakeAnswerRequest) => {
      setPhase("thinking");
      setProblem(undefined);
      try {
        apply(await api.intake.answer(ideaId, body));
        setEditing(undefined);
        focusNext.current = true;
      } catch (e) {
        if (!alive.current) return;
        if (e instanceof ApiError && e.status === 409) {
          try {
            await settle();
            focusNext.current = true;
          } catch (e2) {
            if (alive.current) setProblem({ ...failureOf(e2), retry: () => void post({}) });
          }
        } else {
          // show what the server kept (answers are stored before the model call)
          if (!(e instanceof ApiError && e.status === 0)) {
            await api.intake.get(ideaId).then(
              (s) => alive.current && apply(s),
              () => undefined,
            );
          }
          if (alive.current) setProblem({ ...failureOf(e), retry: () => void post({}) });
        }
      } finally {
        if (alive.current) setPhase("idle");
      }
    },
    [ideaId, apply, settle],
  );

  const load = useCallback(async () => {
    setPhase("loading");
    setProblem(undefined);
    try {
      const s = await api.intake.get(ideaId);
      if (!alive.current) return;
      if (s.status === "none") return void (await post({}));
      apply(s);
      setPhase("idle");
      // answers were saved but the next questions never arrived (a failed model call): ask again, once
      if (s.status === "ask" && pendingOf(s).length === 0 && !resumed.current) {
        resumed.current = true;
        await post({});
      }
    } catch (e) {
      if (!alive.current) return;
      setProblem({ ...failureOf(e), retry: () => void load() });
      setPhase("idle");
    }
  }, [ideaId, apply, post]);

  useEffect(() => {
    void load();
  }, [load]);

  const pending = pendingOf(state);
  const answered = answeredOf(state);
  const busy = phase !== "idle";
  const ready = state?.status === "ready";
  // too many questions: unclear with nothing left to ask, the only way on is to start over
  const hardLimit = state?.status === "unclear" && pending.length === 0;
  const pendingKey = pending.map((x) => x.question.id).join(",");

  // After a turn, focus moves to the first new question.
  useEffect(() => {
    if (busy || !focusNext.current || !pendingKey) return;
    focusNext.current = false;
    const first = cards.current.get(pendingKey.split(",")[0] as string);
    first
      ?.querySelector<HTMLElement>("input:not([disabled]), select:not([disabled]), textarea:not([disabled])")
      ?.focus();
  }, [busy, pendingKey]);

  const setDraft = (q: QuestionData, d: Draft) => setDrafts({ ...drafts, [draftKey(q)]: d });
  const draftOf = (q: QuestionData): Draft => drafts[draftKey(q)] ?? EMPTY_DRAFT;
  const allAnswered = pending.length > 0 && pending.every((x) => isComplete(draftOf(x.question)));
  const pendingAnswers = () =>
    pending
      .filter((x) => isComplete(draftOf(x.question)))
      .map((x) => toAnswer(x.question.id, draftOf(x.question)));
  const track = (id: string) => (el: HTMLElement | null) =>
    void (el ? cards.current.set(id, el) : cards.current.delete(id));

  function next() {
    if (busy) return;
    if (editing) {
      if (isComplete(editing.draft)) void post({ answers: [toAnswer(editing.id, editing.draft)] });
      return;
    }
    if (allAnswered) void post({ answers: pendingAnswers() });
  }

  function skipRest() {
    if (busy) return;
    const answers = pendingAnswers();
    void post({ finish: true, ...(answers.length ? { answers } : {}) });
  }

  async function restart() {
    setConfirmRestart(false);
    setDrafts({});
    setEditing(undefined);
    await post({ restart: true });
  }

  async function saveScenario(scenario: PartialScenario) {
    if (busy || savingScenario) return;
    setSavingScenario(true);
    try {
      await api.ideas.update(ideaId, { scenario });
      onIntakeChanged(ideaId);
      if (stateRef.current?.status === "ready") apply(await api.intake.get(ideaId));
      else await post({}); // the open questions may change with the scenario
    } catch (e) {
      const f = failureOf(e);
      toast.push({ message: `${f.title}. ${f.message}`, tone: "crit" });
    } finally {
      if (alive.current) setSavingScenario(false);
    }
  }

  async function startRun() {
    if (starting) return;
    setStarting(true);
    try {
      const run = await api.runs.start({ ideaId });
      onRunStarted(ideaId);
      trackRun(ideaId, run.runId);
      navigate(`/ideas/${encodeURIComponent(ideaId)}/desk?run=${encodeURIComponent(run.runId)}`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        toast.push({
          message: "The brief is not complete yet. Answer the open questions first.",
          tone: "warn",
        });
        void api.intake.get(ideaId).then(
          (s) => alive.current && apply(s),
          () => undefined,
        );
      } else {
        const f = failureOf(e);
        toast.push({ message: `${f.title}. ${f.message}`, tone: "crit" });
      }
      if (alive.current) setStarting(false);
    }
  }

  async function rerunAsCopy() {
    if (starting) return;
    setStarting(true);
    try {
      const copy = await api.ideas.create({ copyOf: ideaId });
      onIntakeChanged(copy.id);
      navigate(`/ideas/${encodeURIComponent(copy.id)}/brief`);
    } catch (e) {
      const f = failureOf(e);
      toast.push({ message: `${f.title}. ${f.message}`, tone: "crit" });
      if (alive.current) setStarting(false);
    }
  }

  const hasReport = (idea.data?.currentVersion ?? 0) > 0;

  return (
    <section className="ib-page" aria-label="Idea brief">
      <PageHeader
        title="Idea brief"
        description="A few questions so the assessment starts from the right facts. Skip what you cannot answer yet."
        actions={
          state && state.exchanges.length > 0 && !hardLimit ? (
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => setConfirmRestart(true)}
              {...anchorProps("btn", "intake-restart")}
            >
              Start over
            </Button>
          ) : undefined
        }
      />
      <div className="sr-only" role="status" aria-live="polite">
        {announce}
      </div>

      {!state && phase !== "idle" && !problem ? (
        <div className="ib-loading" aria-busy="true" aria-label="Loading the brief">
          <Skeleton lines={4} />
        </div>
      ) : !state && problem ? (
        <ErrorState title={problem.title} message={problem.message} onRetry={problem.retry} />
      ) : state ? (
        <div className="ib-layout">
          <div className="ib-convo">
            <div className="ib-msg" data-from="you">
              <p className="ib-msg-who">Your idea</p>
              <p className="ib-msg-text">{idea.data?.raw ?? ""}</p>
            </div>

            {answered.map((x) =>
              editing?.id === x.question.id ? (
                <IntakeQuestion
                  key={x.question.id}
                  ref={track(x.question.id)}
                  question={x.question}
                  draft={editing.draft}
                  onChange={(d) => setEditing({ id: x.question.id, draft: d })}
                  disabled={busy}
                  answered={busy}
                />
              ) : (
                <IntakeQuestion
                  key={x.question.id}
                  question={x.question}
                  draft={fromAnswer(x.answer)}
                  answered
                  disabled={busy}
                  onEdit={() => setEditing({ id: x.question.id, draft: fromAnswer(x.answer) })}
                  onChange={() => undefined}
                />
              ),
            )}

            {state.status === "unclear" ? (
              <Banner
                tone="warn"
                title={hardLimit ? "This brief cannot continue" : "This idea needs a little more detail"}
                {...(hardLimit
                  ? {
                      action: (
                        <Button variant="primary" disabled={busy} onClick={() => setConfirmRestart(true)} {...anchorProps("btn", "intake-restart")}>
                          Start over
                        </Button>
                      ),
                    }
                  : {})}
              >
                {state.note ?? (hardLimit ? "Start over with a clearer description." : "Answer the question below so the brief can be filled in.")}
              </Banner>
            ) : null}

            {problem ? (
              <Banner
                tone="danger"
                title={problem.title}
                action={<Button onClick={problem.retry}>Try again</Button>}
              >
                {problem.message}
              </Banner>
            ) : null}

            {/* while the model works, the questions just sent stay in view as answered */}
            {!editing
              ? pending.map((x) =>
                  busy ? (
                    isComplete(draftOf(x.question)) ? (
                      <IntakeQuestion
                        key={x.question.id}
                        question={x.question}
                        draft={draftOf(x.question)}
                        answered
                        disabled
                        onChange={() => undefined}
                      />
                    ) : null
                  ) : (
                    <IntakeQuestion
                      key={x.question.id}
                      ref={track(x.question.id)}
                      question={x.question}
                      draft={draftOf(x.question)}
                      onChange={(d) => setDraft(x.question, d)}
                    />
                  ),
                )
              : null}

            {phase === "thinking" ? (
              <div className="ib-msg ib-thinking" data-from="assistant" aria-hidden="true">
                <Spinner size="sm" />
                <span>Reading your answers…</span>
              </div>
            ) : null}

            {ready && !busy ? (
              <p className="ib-ready">
                The brief is ready. Check the summary, change anything you need, then start due diligence.
              </p>
            ) : null}

            {(pending.length > 0 || editing) && !busy ? (
              <div className="ib-actions">
                <Button
                  variant="primary"
                  disabled={editing ? !isComplete(editing.draft) : !allAnswered}
                  onClick={next}
                  {...anchorProps("btn", "intake-next")}
                >
                  {editing ? "Save answer" : "Continue"}
                </Button>
                {editing ? (
                  <Button
                    variant="ghost"
                    onClick={() => setEditing(undefined)}
                    {...anchorProps("btn", "intake-cancel")}
                  >
                    Cancel
                  </Button>
                ) : canSkipRest(state) ? (
                  <Button variant="ghost" onClick={skipRest} {...anchorProps("btn", "intake-finish")}>
                    Skip the rest
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>

          <BriefSummary
            brief={state.brief}
            scenario={state.scenario}
            filled={filledCount(state)}
            {...(!ready ? { asked: { asked: state.asked, max: state.maxQuestions } } : {})}
            busy={busy || savingScenario}
            onMarket={(market) => void saveScenario({ ...state.scenario, market })}
            onFunding={(funding) => void saveScenario({ ...state.scenario, funding })}
            {...(ready && idea.data
              ? {
                  confirm: {
                    ideaId,
                    hasReport,
                    starting,
                    onStart: () => void startRun(),
                    onRerun: () => void rerunAsCopy(),
                  },
                }
              : {})}
          />
        </div>
      ) : null}

      <ConfirmDialog
        open={confirmRestart}
        title="Start over?"
        description="This clears your answers and the brief for this idea. It cannot be undone."
        confirmLabel="Start over"
        tone="danger"
        onConfirm={() => void restart()}
        onCancel={() => setConfirmRestart(false)}
      />
    </section>
  );
}
