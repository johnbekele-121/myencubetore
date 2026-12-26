// The decision block at the top of the Report: verdict, overall, confidence, lens, then what explains the verdict.
import { Link } from "react-router-dom";
import type { Assessment, Question } from "@mye/contracts";
import { Badge, StatusDot } from "@mye/ui";
import { anchorProps } from "../../anchors";
import { CONFIDENCE_HELP, CONFIDENCE_LABEL, CONFIDENCE_TONE, coverageText, lensText, nextLevelText, provisionalText, VERDICT_LABEL, VERDICT_MEANING, VERDICT_TONE } from "../../lib/verdict";
import { dealbreakerText, decisionSummary, isModel2, reasonText, type LabelOf } from "./decisionText";
import { fmt } from "./parts";

export function DecisionBlock({
  ideaId,
  assessment: a,
  label,
  openQuestions,
  anyOpenQuestions = false,
  onOpenDimension,
}: {
  ideaId: string;
  assessment: Assessment;
  label: LabelOf;
  /** Open questions by dimension key. */
  openQuestions: ReadonlyMap<string, Question[]>;
  /** The idea has open questions, even if none is tied to a dimension (asked before dimensions were recorded). */
  anyOpenQuestions?: boolean;
  onOpenDimension: (dimensionKey: string) => void;
}) {
  const model2 = isModel2(a);
  const conditions = a.reasons.map((r) => reasonText(r, a, label)).filter((t): t is string => t !== undefined);
  const needed = model2 ? a.missingEvidence : [];
  const qa = `/ideas/${encodeURIComponent(ideaId)}/qa`;
  return (
    <section className="rp-decision" aria-labelledby="rp-decision-h" aria-describedby="rp-decision-sum" data-verdict={a.verdict}>
      <h2 id="rp-decision-h" className="rp-sr">
        Decision
      </h2>
      <p id="rp-decision-sum" className="rp-sr" data-testid="decision-summary">
        {decisionSummary(a)}
      </p>
      <div className="rp-decision-top">
        <div className="rp-decision-verdict" {...anchorProps("verdict", "gate")}>
          <span className="rp-kicker">Verdict</span>
          <b className="rp-verdict-label">
            <StatusDot tone={VERDICT_TONE[a.verdict]}>{VERDICT_LABEL[a.verdict]}</StatusDot>
          </b>
          <span className="rp-note">{VERDICT_MEANING[a.verdict]}</span>
        </div>
        {a.verdict === "incomplete" ? (
          <div className="rp-decision-fig rp-decision-wide" {...anchorProps("kpi", "overall")}>
            <span className="rp-kicker">Coverage</span>
            <b className="rp-fig">{coverageText(a.assessed, a.total)}</b>
            <span className="rp-note rp-provisional">{provisionalText(fmt(a.overall), a.assessed)}</span>
          </div>
        ) : (
          <>
            <div className="rp-decision-fig" {...anchorProps("kpi", "overall")}>
              <span className="rp-kicker">Overall score</span>
              <b className="rp-fig">{`${fmt(a.overall)} / 10`}</b>
              <span className="rp-note">{[a.assessed < a.total ? `Based on ${a.assessed} of ${a.total} dimensions` : "", `Gate ${fmt(a.gate)}`].filter(Boolean).join(". ")}</span>
            </div>
            <div className="rp-decision-fig">
              <span className="rp-kicker">Confidence</span>
              <b className="rp-fig">
                <Badge tone={CONFIDENCE_TONE[a.confidence]}>{CONFIDENCE_LABEL[a.confidence]}</Badge>
              </b>
              <span className="rp-note">{model2 ? CONFIDENCE_HELP : `${CONFIDENCE_HELP} For information only: it does not change this verdict.`}</span>
            </div>
          </>
        )}
      </div>
      {model2 ? <p className="rp-note rp-lens">{lensText(a.lens)}.</p> : null}

      {a.dealbreakers.length ? (
        <div className="rp-why">
          <h3>Blockers</h3>
          <ul className="rp-why-list">
            {a.dealbreakers.map((d) => (
              <li key={d.dimension}>{dealbreakerText(d, label)}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {conditions.length ? (
        <div className="rp-why">
          <h3>{a.verdict === "conditional" ? "Conditions" : "Why"}</h3>
          <ul className="rp-why-list">
            {conditions.map((t, i) => (
              <li key={i}>{t}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {needed.length ? (
        <div className="rp-why">
          <h3>Evidence needed</h3>
          <ul className="rp-need">
            {needed.map((key) => {
              const d = a.dimensions.find((x) => x.key === key);
              const raise = d ? nextLevelText(d) : undefined;
              const open = openQuestions.get(key) ?? [];
              const first = open[0];
              return (
                <li key={key} className="rp-need-item">
                  <p className="rp-need-head">
                    <b>{label(key)}</b>
                    {d ? <Badge tone={CONFIDENCE_TONE[d.confidence]}>{`${CONFIDENCE_LABEL[d.confidence]} confidence`}</Badge> : null}
                  </p>
                  <p className="rp-need-text">{raise ? `To raise it: ${raise}.` : "Add cited sources, or answer the open questions."}</p>
                  <p className="rp-need-actions">
                    {first ? (
                      <Link to={`${qa}?question=${encodeURIComponent(first.id)}`}>
                        {open.length === 1 ? `Answer 1 open question about ${label(key)}` : `Answer ${open.length} open questions about ${label(key)}`}
                      </Link>
                    ) : anyOpenQuestions ? (
                      <Link to={qa}>Open the Q&amp;A screen</Link>
                    ) : null}
                    <button type="button" className="rp-link" onClick={() => onOpenDimension(key)}>
                      {`Show findings for ${label(key)}`}
                    </button>
                  </p>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
