import { useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import type { AnswerVerdict, Question } from "@mye/contracts";
import { Avatar, Badge, Button, EmptyState, ErrorState, Spinner } from "@mye/ui";
import { ApiError, api, type AnswerResult, type PersonaCard } from "../../api/client";
import { anchorProps } from "../../anchors";
import { useIdeaId } from "../../app/useIdeaId";
import { invalidate, invalidatePrefix, useQuery } from "../../state/useQuery";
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
      <p className="qa-head">
        <Badge tone={VERDICT_TONE[verdict.verdict]}>Verdict: {verdict.verdict}</Badge>
      </p>
      <ul className="qa-checks" aria-label="Checks">
        {verdict.checks.map((c, i) => (
          <li key={i}>
            <Badge tone={c.passed ? "good" : "crit"}>{c.passed ? "Pass" : "Fail"}</Badge>
            <span>{c.check}</span>
            {c.note ? <span className="qa-note">{c.note}</span> : null}
          </li>
        ))}
      </ul>
      <p>{verdict.summary}</p>
    </div>
  );
}

function AnswerCard({ ideaId, question }: { ideaId: string; question: Question }) {
  const [text, setText] = useState("");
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
      setText("");
      invalidate(`questions:${ideaId}`);
      if (res.version !== undefined) {
        invalidate("ideas");
        invalidate(`idea:${ideaId}`);
        invalidatePrefix(`report:${ideaId}:`);
      }
    } catch (e) {
      setError(describeError(e));
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  const stored = question.answer;
  return (
    <li className="qa-card" {...anchorProps("qa", aid)}>
      <div className="qa-head">
        <Badge tone={STATUS_TONE[question.status]}>{question.status}</Badge>
        <span className="qa-note">{question.dimension}</span>
      </div>
      <p className="qa-question">{question.question}</p>
      <p className="qa-why">Why: {question.why}</p>
      <ol className="qa-rubric" aria-label="Rubric">
        {question.rubric.map((r, i) => (
          <li key={i}>{r}</li>
        ))}
      </ol>
      {stored && !result ? (
        <>
          <p className="qa-answer">{stored.answer}</p>
          {stored.verdict ? <VerdictView verdict={stored.verdict} /> : null}
        </>
      ) : null}
      {!readOnly ? (
        <form
          className="qa-form"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <label htmlFor={inputId}>{question.status === "open" ? "Your answer" : "Answer again"}</label>
          <textarea id={inputId} value={text} onChange={(e) => setText(e.target.value)} disabled={pending} aria-invalid={over || undefined} {...anchorProps("qa-input", aid)} />
          <div className="qa-form-row">
            <span className="qa-count" data-over={over} aria-label="Characters used">
              {text.length}/{MAX_ANSWER}
            </span>
            <Button type="submit" variant="primary" size="sm" loading={pending} disabled={pending || !text.trim() || over} {...anchorProps("qa-submit", aid)}>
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
    </li>
  );
}

function QaView({ ideaId, questions, cards }: { ideaId: string; questions: Question[]; cards: PersonaCard[] }) {
  const groups = useMemo(() => {
    const order = new Map(cards.map((c, i) => [c.id as string, i]));
    const by = new Map<string, Question[]>();
    for (const q of questions) by.set(q.by, [...(by.get(q.by) ?? []), q]);
    return [...by.entries()].sort(([a], [b]) => (order.get(a) ?? 999) - (order.get(b) ?? 999) || a.localeCompare(b));
  }, [questions, cards]);
  return (
    <>
      {groups.map(([persona, qs]) => {
        const card = cards.find((c) => c.id === persona);
        return (
          <section key={persona} className="qa-group" aria-label={`Questions from ${card?.name ?? persona}`}>
            <div className="qa-group-head">
              <Avatar initials={card?.initials ?? persona.slice(0, 2).toUpperCase()} color={card?.color} />
              <h2>{card?.name ?? persona}</h2>
            </div>
            <ul className="qa-list">
              {qs.map((q) => (
                <AnswerCard key={q.id} ideaId={ideaId} question={q} />
              ))}
            </ul>
          </section>
        );
      })}
    </>
  );
}

function QaBody() {
  const ideaId = useIdeaId();
  const q = useQuery(ideaId ? `questions:${ideaId}` : null, (signal) => api.qa.questions(ideaId as string, { signal }));
  const personas = useQuery("personas", (signal) => api.personas.list({ signal }));
  if (!ideaId) return <EmptyState title="No idea selected" description="Pick an idea from the workspace." />;
  if (q.loading) return <Spinner label="Loading questions" />;
  if (q.error && !q.data) return <ErrorState title="Could not load questions" message={q.error.message} onRetry={q.refetch} />;
  if (!q.data || q.data.questions.length === 0) return <EmptyState title="No questions yet" description="Questions appear after a run, when personas want to grill you." />;
  return <QaView ideaId={ideaId} questions={q.data.questions} cards={personas.data ?? []} />;
}

export default function QaPage() {
  return (
    <section aria-labelledby="page-title" className="qa">
      <h1 id="page-title">Q&A</h1>
      <QaBody />
    </section>
  );
}
