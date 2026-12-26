import type { CSSProperties } from "react";
import { Button, Card, Chip, Field, Select } from "@mye/ui";
import type { IdeaBrief, PartialScenario } from "../../api/client";
import { anchorProps } from "../../anchors";
import { COUNTRIES, countryName } from "../workspace/countries";
import { BRIEF_FIELDS, FUNDING, FUNDING_LABEL, TOTAL_ITEMS } from "./model";

export interface BriefSummaryProps {
  brief: IdeaBrief;
  scenario: PartialScenario;
  filled: number;
  /** Question X of up to Y; omitted once the brief is ready. */
  asked?: { asked: number; max: number };
  /** Scenario edits are saved by the parent. */
  onMarket: (code: string) => void;
  onFunding: (f: (typeof FUNDING)[number]) => void;
  busy?: boolean;
}

function Value({ v }: { v: string | undefined }) {
  if (v === undefined) return <span className="ib-dim">Not answered yet</span>;
  if (v === "unknown") return <span className="ib-dim">Unknown</span>;
  return <>{v}</>;
}

/** The brief so far: read-only fields, editable market and funding, progress, and (when ready) the start step. */
export function BriefSummary({ brief, scenario, filled, asked, onMarket, onFunding, busy = false }: BriefSummaryProps) {
  return (
    <Card as="section" aria-label="Brief summary" title="Brief" className="ib-summary">
      <div className="ib-progress">
        <p className="ib-progress-text">
          {filled} of {TOTAL_ITEMS} brief items filled
        </p>
        <div className="ib-bar" role="progressbar" aria-label="Brief items filled" aria-valuemin={0} aria-valuemax={TOTAL_ITEMS} aria-valuenow={filled} style={{ "--v": filled, "--max": TOTAL_ITEMS } as CSSProperties}>
          <span className="ib-bar-fill" />
        </div>
        {asked && asked.asked > 0 ? (
          <p className="ib-progress-sub">
            Question {Math.min(asked.asked, asked.max)} of up to {asked.max}
          </p>
        ) : null}
      </div>

      <dl className="ib-fields">
        {BRIEF_FIELDS.map((f) => (
          <div key={f.key} className="ib-field">
            <dt>{f.label}</dt>
            <dd>
              <Value v={brief[f.key]} />
            </dd>
          </div>
        ))}
      </dl>

      {/* Until market and funding have a value they are answered in the conversation; here they are plain rows. */}
      {!scenario.market || !scenario.funding ? (
        <dl className="ib-fields">
          {!scenario.market ? (
            <div className="ib-field">
              <dt>Market</dt>
              <dd>
                <Value v={undefined} />
              </dd>
            </div>
          ) : null}
          {!scenario.funding ? (
            <div className="ib-field">
              <dt>Funding</dt>
              <dd>
                <Value v={undefined} />
              </dd>
            </div>
          ) : null}
        </dl>
      ) : null}

      {scenario.market || scenario.funding ? (
        <div className="ib-scenario">
          {scenario.market ? (
            <Field label="Market" hint={`Launching in ${countryName(scenario.market)}.`}>
              <Select value={scenario.market} disabled={busy} onChange={(e) => e.target.value && onMarket(e.target.value)} {...anchorProps("scn", "market", "country")}>
                {COUNTRIES.map((c) => (
                  <option key={c.code} value={c.code}>
                    {c.name} ({c.code})
                  </option>
                ))}
              </Select>
            </Field>
          ) : null}
          {scenario.funding ? (
            <div className="ib-funding" role="group" aria-label="Funding">
              <span className="ib-funding-label">Funding</span>
              <div className="ib-chips">
                {FUNDING.map((f) => (
                  <Chip key={f} selected={scenario.funding === f} disabled={busy} onClick={() => onFunding(f)} {...anchorProps("scn", "funding", f)}>
                    {FUNDING_LABEL[f]}
                  </Chip>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </Card>
  );
}

export interface ReadyConfirmProps {
  hasReport: boolean;
  starting: boolean;
  onStart: () => void;
  onRerun: () => void;
}

/** The confirmation step once the brief is ready. Rendered first in the layout so it is the top of the page on a phone. */
export function ReadyConfirm({ hasReport, starting, onStart, onRerun }: ReadyConfirmProps) {
  return (
    <section className="ib-confirm" aria-label="Start due diligence">
      <p className="ib-confirm-text">{hasReport ? "This idea already has a report. Re-running starts a new idea with the same brief, so the first report stays as it is." : "The brief is ready. Check the summary, change anything you need, then start due diligence."}</p>
      {hasReport ? (
        <Button variant="primary" loading={starting} onClick={onRerun} {...anchorProps("btn", "rerun-copy")}>
          Re-run as a new idea
        </Button>
      ) : (
        <Button variant="primary" loading={starting} onClick={onStart} {...anchorProps("btn", "start-run")}>
          Start due diligence
        </Button>
      )}
    </section>
  );
}
