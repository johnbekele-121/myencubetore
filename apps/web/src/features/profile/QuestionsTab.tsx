import { useMemo, useRef, useState, type ReactNode } from "react";
import { Badge, Banner, Button, ErrorState, QuestionCard, Skeleton, StatusDot } from "@mye/ui";
import { useEffect } from "react";
import { useSearchParams } from "react-router-dom";
import { anchorProps } from "../../anchors";
import { ApiError, type Api, type ProfileFact, type ProfileFacts, type ProfileQuestion, type ProfileQuestionList } from "../../api/client";
import { onProfileChanged } from "../../state/invalidate";
import { pruneDrafts, useDraft } from "../../state/useDraft";
import { useOpenQuestions } from "../../state/profileQuestions";
import { useQuery } from "../../state/useQuery";
import { KEYS, seg } from "./common";
import { errorCode, profileProblem } from "./errors";

export const KIND_LABEL: Record<ProfileQuestion["kind"], string> = {
  conflict: "Conflict",
  duplicate: "Possible duplicate",
  ambiguous: "Unclear",
  "unclear-type": "Type unclear",
  "missing-detail": "Missing detail",
};

/** Fixed, user-facing texts for a failed answer. Server messages are never shown. */
export function answerProblem(e: unknown): string {
  switch (errorCode(e)) {
    case "nothing_to_store":
      return "That answer only contained personal details, which are never stored. Describe the professional fact instead.";
    case "clarify_failed":
      return "That answer could not be applied. Try again or pick one of the choices.";
    default:
      return profileProblem(e).detail;
  }
}

export const TIMEOUT_TEXT = "That took too long and was not applied. Try again or pick one of the choices.";
const DRAFT_PREFIX = "profile-question:";

/** The request may have reached the server (timeout or dropped connection): the answer could have been applied. */
const isUncertain = (e: unknown): boolean => e instanceof ApiError && (e.status === 504 || e.status === 0 || errorCode(e) === "upstream_timeout");

const idOf = (qid: string) => `pq-${seg(qid)}`;

function FactsInvolved({ question, facts }: { question: ProfileQuestion; facts: ProfileFact[] | undefined }) {
  const rows = question.factIds.map((id) => facts?.find((f) => f.id === id)).filter((f): f is ProfileFact => f !== undefined);
  if (rows.length === 0) return null;
  return (
    <ul className="plain pq-facts" aria-label="Facts involved">
      {rows.map((f) => (
        <li key={f.id} className="pq-fact">
          <span className="pf-text">{f.text}</span>
          <span className="pq-fact-meta">
            <span className="pf-muted">{f.nodeType}</span>
            <StatusDot tone={f.status === "confirmed" ? "good" : "warn"}>{f.status === "confirmed" ? "Confirmed" : "Pending"}</StatusDot>
          </span>
        </li>
      ))}
    </ul>
  );
}

function OpenQuestion({ api, question: q, facts, highlight, onDone }: { api: Api; question: ProfileQuestion; facts: ProfileFact[] | undefined; highlight: boolean; onDone: (q: ProfileQuestion, text: string) => void }) {
  // typed text survives a reload; the chosen option does not (one tap to redo)
  const [text, setText, clearText] = useDraft(`profile-question:${q.id}:text`);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState<"answer" | "dismiss" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const inflight = useRef(false);
  const canSave = selected.length > 0 || text.trim().length > 0;

  /** After a failed save: read the question again. If it is no longer open, show what happened; otherwise `stillOpen` decides. */
  async function settle(stillOpen: "message" | "quiet") {
    try {
      const l = await api.profile.questions.list("all");
      const cur = l.questions.find((x) => x.id === q.id);
      onProfileChanged();
      if (cur && cur.status !== "open") {
        clearText();
        const note = stillOpen === "quiet" ? (cur.status === "dismissed" ? "This question was already skipped." : "This question was already answered.") : "";
        onDone(cur, [note, cur.outcome ?? (stillOpen === "message" ? "Answer saved." : "")].filter(Boolean).join(" "));
        return;
      }
    } catch {
      onProfileChanged();
    }
    if (stillOpen === "message") setProblem(TIMEOUT_TEXT);
  }

  async function run(kind: "answer" | "dismiss") {
    if (inflight.current) return; // a second press while the first is still on its way
    inflight.current = true;
    setBusy(kind);
    setProblem(null);
    try {
      // a choice sends only `selected`, typed text only `text`: never both
      const r = kind === "answer" ? await api.profile.questions.answer(q.id, selected.length > 0 ? { selected: [selected[0]!] } : { text: text.trim() }) : await api.profile.questions.dismiss(q.id);
      clearText();
      onDone(r.question, r.question.outcome ?? (kind === "answer" ? "Answer saved." : "Skipped. Your facts stay as they were."));
      onProfileChanged();
    } catch (e) {
      if (errorCode(e) === "not_open") await settle("quiet");
      else if (isUncertain(e)) await settle("message");
      else setProblem(answerProblem(e));
    } finally {
      inflight.current = false;
      setBusy(null);
    }
  }

  return (
    <div id={idOf(q.id)} className="pq-card" data-highlight={highlight ? "true" : undefined}>
      <QuestionCard
        question={q.text}
        {...(q.why ? { why: q.why } : {})}
        kind="single"
        options={q.options}
        allowOther={q.allowOther}
        selected={selected}
        text={text}
        onChange={(v) => {
          setSelected(v.selected);
          setText(v.text);
        }}
        disabled={busy !== null}
        eyebrow={<Badge tone="accent">{KIND_LABEL[q.kind]}</Badge>}
        intro={<FactsInvolved question={q} facts={facts} />}
        optionProps={(v) => anchorProps("profile", q.id, v)}
        otherProps={anchorProps("profile", q.id, "other")}
        footer={
          <>
            <Button variant="primary" size="sm" loading={busy === "answer"} disabled={!canSave || busy !== null} onClick={() => void run("answer")} {...anchorProps("btn", "answer-question", q.id)}>
              Save answer
            </Button>
            <Button variant="ghost" size="sm" disabled={busy !== null} onClick={() => void run("dismiss")} aria-label={`Skip: ${q.text}`} {...anchorProps("btn", "dismiss-question", q.id)}>
              Skip
            </Button>
          </>
        }
      />
      {problem ? (
        <Banner tone="danger" action={<Button size="sm" variant="ghost" onClick={() => setProblem(null)}>Dismiss</Button>}>
          {problem}
        </Banner>
      ) : null}
    </div>
  );
}

function Outcome({ question, text }: { question: ProfileQuestion; text: string }) {
  return (
    <div className="pq-outcome" role="status" id={idOf(question.id)}>
      <Badge tone="good">{question.status === "dismissed" ? "Skipped" : "Answered"}</Badge>
      <p>{text}</p>
    </div>
  );
}

export function QuestionsTab({ api }: { api: Api }) {
  const [params] = useSearchParams();
  const focusId = params.get("question") ?? undefined;
  const open = useOpenQuestions(api);
  const all = useQuery<ProfileQuestionList>(KEYS.questionsAll, (signal) => api.profile.questions.list("all", { signal }));
  const facts = useQuery<ProfileFacts>(KEYS.facts, (signal) => api.profile.facts(undefined, { signal }));
  // answered here: stays on screen as its outcome sentence where the card was, until the tab is left
  const [done, setDone] = useState<Record<string, { question: ProfileQuestion; text: string; index: number }>>({});
  const openList = useMemo(() => open.data?.questions ?? [], [open.data]);

  const rows = useMemo(() => {
    const list: ({ kind: "open"; q: ProfileQuestion } | { kind: "done"; q: ProfileQuestion; text: string })[] = openList.filter((q) => !done[q.id]).map((q) => ({ kind: "open" as const, q }));
    for (const d of Object.values(done).sort((a, b) => a.index - b.index)) list.splice(Math.min(d.index, list.length), 0, { kind: "done", q: d.question, text: d.text });
    return list;
  }, [openList, done]);

  // arriving from a fact's "Question open" link: bring that question into view
  const rowCount = rows.length;
  useEffect(() => {
    if (!focusId || rowCount === 0) return;
    const el = document.getElementById(idOf(focusId));
    if (el && typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "center" });
  }, [focusId, rowCount]);

  // typed-answer drafts of questions that are no longer open are dropped once the open list is known
  const openData = open.data;
  useEffect(() => {
    if (!openData) return;
    const ids = new Set(openData.questions.map((x) => x.id));
    pruneDrafts(DRAFT_PREFIX, (rest) => ids.has(rest.replace(/:text$/, "")));
  }, [openData]);

  if (open.loading) return <Skeleton lines={4} />;
  if (!open.data) return <ErrorState title="Could not load questions" message={profileProblem(open.error).detail} onRetry={open.refetch} />;

  const history = (all.data?.questions ?? []).filter((q) => q.status !== "open");
  const onDone = (q: ProfileQuestion, text: string) => {
    const index = rows.findIndex((r) => r.q.id === q.id);
    setDone((d) => ({ ...d, [q.id]: { question: q, text, index: Math.max(index, 0) } }));
  };

  let body: ReactNode;
  if (rows.length === 0) body = <p className="pf-muted">Nothing needs your input right now.</p>;
  else
    body = (
      <ul className="plain pq-list" aria-label="Open questions">
        {rows.map((r) => (
          <li key={r.q.id}>{r.kind === "open" ? <OpenQuestion api={api} question={r.q} facts={facts.data?.facts} highlight={r.q.id === focusId} onDone={onDone} /> : <Outcome question={r.q} text={r.text} />}</li>
        ))}
      </ul>
    );

  return (
    <div className="pf-stack">
      <section className="pf-block" aria-label="Questions that need your input">
        <h3>Needs your input</h3>
        <p className="pf-muted">Anything unclear or conflicting in what you imported. Answering corrects your facts. A fact with an open question cannot be confirmed yet.</p>
        {body}
      </section>
      {history.length > 0 ? (
        <details className="pq-history">
          <summary>Answered ({history.length})</summary>
          <ul className="plain" aria-label="Answered questions">
            {history.map((q) => (
              <li key={q.id} className="pq-past">
                <p>{q.text}</p>
                <p className="pf-muted">
                  {q.status === "dismissed" ? "Skipped. " : ""}
                  {q.outcome ?? (q.status === "dismissed" ? "Your facts stay as they were." : "Answered.")}
                </p>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}
