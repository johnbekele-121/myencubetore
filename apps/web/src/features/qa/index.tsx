import { useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import type { AnswerVerdict, Question } from "@mye/contracts";
import { Avatar, Button, EmptyState, ErrorState, Field, PageHeader, Skeleton, StatusDot, Table, Textarea, type TableColumn } from "@mye/ui";
import { ApiError, api, type AnswerResult, type PersonaCard } from "../../api/client";
import { anchorProps } from "../../anchors";
import { useIdeaId } from "../../app/useIdeaId";
import { onAnswersSaved } from "../../state/invalidate";
import { useDraft } from "../../state/useDraft";
import { useQuery } from "../../state/useQuery";
import { RescoreStatus, patchQuestionRescore } from "./RescoreStatus";
import "./qa.css";

export const MAX_ANSWER = 4000;

type Tone = "good" | "warn" | "crit" | "neutral" | "accent";
const STATUS_TONE: Record<Question["status"], Tone> = { open: "neutral", answered: "warn", accepted: "good", rejected: "crit" };
const VERDICT_TONE: Record<AnswerVerdict["verdict"], Tone> = { accepted: "good", partial: "warn", rejected: "crit" };

/** Anchor ids allow [A-Za-z0-9_.-]; question ids may carry ':'. */
export const anchorId = (questionId: string): string => questionId.replace(/[^A-Za-z0-9_.-]/g, "_");

function describeError(e: unknown): string {
  if (e instanceof ApiError) {
    const detail = e.messages.length ? ` ${e.messages.join("; ")}` : "";
    if (e.status === 409) return `Conflict: ${e.error}.${detail}`;
    if (e.status === 502) return `The evaluator is unavailable: ${e.error}.${detail}`;
    return `${e.error}.${detail}`;
  }
  return "Something went wrong.";
}

function VerdictView({ verdict }: { verdict: AnswerVerdict }) {
  return (
    <div className="qa-verdict">
      <StatusDot tone={VERDICT_TONE[verdict.verdict]}>Verdict: {verdict.verdict}</StatusDot>
      <p>{verdict.summary}</p>
      <ul className="qa-checks" aria-label="Checks">
        {verdict.checks.map((c, i) => (
          <li key={i}>
            <StatusDot tone={c.passed ? "good" : "crit"}>{c.passed ? "Pass" : "Fail"}</StatusDot>
            <span>{c.check}</span>
            {c.note ? <span className="qa-note">{c.note}</span> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

function AnswerPanel({ ideaId, question, card }: { ideaId: string; question: Question; card: PersonaCard | undefined }) {
  const [text, setText, clearText] = useDraft(`qa:${ideaId}:${question.id}`);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<AnswerResult | null>(null);
  const inFlight = useRef(false);
  const aid = anchorId(question.id);
  const inputId = `qa-answer-${aid}`;
  const readOnly = question.status === "accepted";
  const over = text.length > MAX_ANSWER;

  async function submit() {
    if (inFlight.current || pending) return; // double-submit guard
    const answer = text.trim();
    if (!answer || answer.length > MAX_ANSWER) return;
    inFlight.current = true;
    setPending(true);
    setError(null);
    try {
      const res = await api.qa.answer(ideaId, { questionId: question.id, answer });
      setResult(res);
      clearText();
      if (res.rescore) patchQuestionRescore(ideaId, question.id, res.rescore);
      onAnswersSaved(ideaId, res.version !== undefined);
    } catch (e) {
      setError(describeError(e));
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  const stored = question.answer;
  return (
    <div className="qa-panel" role="region" aria-label="Question detail">
      <div className="qa-meta">
        <span className="qa-persona">
          <Avatar initials={card?.initials ?? question.by.slice(0, 2).toUpperCase()} color={card?.color} />
          {card?.name ?? question.by}
        </span>
        <span>{question.dimension}</span>
        <StatusDot tone={STATUS_TONE[question.status]}>{question.status}</StatusDot>
      </div>
      <h2>{question.question}</h2>
      <div className="qa-block">
        <h3>Why it matters</h3>
        <p>{question.why}</p>
      </div>
      <div className="qa-block">
        <h3>A good answer covers</h3>
        <ol className="qa-rubric" aria-label="Rubric">
          {question.rubric.map((r, i) => (
            <li key={i}>{r}</li>
          ))}
        </ol>
      </div>
      {/* one wrapper in both states, so the re-check's live region stays mounted when a new answer changes what is around it */}
      <div className={stored && !result ? "qa-block" : "qa-passthrough"}>
        {stored && !result ? (
          <>
            <h3>Your answer</h3>
            <p className="qa-answer">{stored.answer}</p>
          </>
        ) : null}
        {/* the score re-check sits right under the answer, above the checks, so it is not buried below them */}
        <RescoreStatus ideaId={ideaId} question={question} />
        {stored?.verdict && !result ? <VerdictView verdict={stored.verdict} /> : null}
      </div>
      {!readOnly ? (
        <form
          className="qa-form"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Field label={question.status === "open" ? "Your answer" : "Answer again"}>
            <Textarea id={inputId} rows={6} value={text} onChange={(e) => setText(e.target.value)} disabled={pending} invalid={over} {...anchorProps("qa-input", aid)} />
          </Field>
          <div className="qa-form-row">
            <span className="qa-count" data-over={over} aria-label="Characters used">
              {text.length}/{MAX_ANSWER}
            </span>
            <Button type="submit" variant="primary" loading={pending} disabled={pending || !text.trim() || over} {...anchorProps("qa-submit", aid)}>
              Submit answer
            </Button>
          </div>
        </form>
      ) : null}
      {error ? (
        <p className="qa-err" role="alert">
          {error}
        </p>
      ) : null}
      <div aria-live="polite">
        {result ? (
          <>
            <VerdictView verdict={result.verdict} />
            {result.version !== undefined ? (
              <p>
                Report updated to v{result.version} <Link to={`/ideas/${encodeURIComponent(ideaId)}/report`}>Show in report</Link>
              </p>
            ) : null}
            {result.patchError ? <p className="qa-warn">The answer was evaluated but the report patch was not applied: {result.patchError}</p> : null}
          </>
        ) : null}
      </div>
    </div>
  );
}

function QaView({ ideaId, questions, cards }: { ideaId: string; questions: Question[]; cards: PersonaCard[] }) {
  const sorted = useMemo(() => {
    const order = new Map(cards.map((c, i) => [c.id as string, i]));
    return [...questions].sort((a, b) => (order.get(a.by) ?? 999) - (order.get(b.by) ?? 999) || a.by.localeCompare(b.by));
  }, [questions, cards]);
  // `?question=<id>` opens that question (the Report links its open questions here)
  const [params] = useSearchParams();
  // a click picks a question; a new `?question=` value (Report links, back/forward) takes over from the click
  const asked = params.get("question");
  const [picked, setPicked] = useState<{ id: string; forParam: string | null } | null>(null);
  const chosen = picked && picked.forParam === asked ? picked.id : asked;
  const panelRef = useRef<HTMLDivElement>(null);
  // an id that matches no question leaves the list unselected (nothing is silently opened instead)
  const unknownAsked = chosen !== null && !sorted.some((q) => q.id === chosen);
  const current: Question | undefined = unknownAsked ? undefined : (sorted.find((q) => q.id === chosen) ?? sorted.find((q) => q.status === "open") ?? sorted[0]);
  const count = (s: Question["status"]) => questions.filter((q) => q.status === s).length;
  const rejected = count("rejected");
  const persona = (id: string) => cards.find((c) => c.id === id);
  const columns: TableColumn<Question>[] = [
    {
      id: "by",
      header: "Asked by",
      width: "11rem",
      cell: (q) => (
        <span className="qa-persona">
          <Avatar initials={persona(q.by)?.initials ?? q.by.slice(0, 2).toUpperCase()} color={persona(q.by)?.color} />
          {persona(q.by)?.name ?? q.by}
        </span>
      ),
    },
    { id: "dim", header: "Dimension", width: "8rem", cell: (q) => q.dimension },
    { id: "status", header: "Status", width: "8rem", cell: (q) => <StatusDot tone={STATUS_TONE[q.status]}>{q.status}</StatusDot> },
    {
      id: "q",
      header: "Question",
      rowHeader: true,
      cell: (q) => (
        <button
          type="button"
          className="qa-pick"
          aria-pressed={q.id === current?.id}
          onClick={() => {
            setPicked({ id: q.id, forParam: asked });
            panelRef.current?.scrollIntoView?.({ block: "nearest" });
          }}
          {...anchorProps("qa", anchorId(q.id))}
        >
          {q.question}
        </button>
      ),
    },
  ];
  return (
    <>
      <PageHeader title="Q&A" description={`${count("open")} open, ${count("answered")} answered, ${count("accepted")} accepted${rejected ? `, ${rejected} rejected` : ""}. Pick a question to answer it.`} />
      <div className="qa-split">
        <Table columns={columns} rows={sorted} rowKey={(q) => q.id} label="Questions" isSelected={(q) => q.id === current?.id} />
        <div ref={panelRef}>
          {current ? (
            <AnswerPanel key={current.id} ideaId={ideaId} question={current} card={persona(current.by)} />
          ) : (
            <p className="qa-muted" role="status">
              That question was not found. Pick one from the list.
            </p>
          )}
        </div>
      </div>
    </>
  );
}

function Plain({ children }: { children: React.ReactNode }) {
  return (
    <>
      <PageHeader title="Q&A" description="Questions the personas want you to answer." />
      {children}
    </>
  );
}

function QaBody() {
  const ideaId = useIdeaId();
  const q = useQuery(ideaId ? `questions:${ideaId}` : null, (signal) => api.qa.questions(ideaId as string, { signal }));
  const personas = useQuery("personas", (signal) => api.personas.list({ signal }));
  if (!ideaId) return <Plain><EmptyState title="No idea selected" description="Pick an idea from the workspace." /></Plain>;
  if (q.loading) return <Plain><Skeleton lines={5} /></Plain>;
  if (q.error && !q.data) return <Plain><ErrorState title="Could not load questions" message={q.error.message} onRetry={q.refetch} /></Plain>;
  if (!q.data || q.data.questions.length === 0) return <Plain><EmptyState title="No questions yet" description="Questions appear after a run, when personas want to grill you." /></Plain>;
  return <QaView ideaId={ideaId} questions={q.data.questions} cards={personas.data ?? []} />;
}

export default function QaPage() {
  return (
    <section aria-label="Q&A page" className="qa">
      <QaBody />
    </section>
  );
}
