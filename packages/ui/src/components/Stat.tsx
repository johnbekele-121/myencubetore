import type { ReactNode } from "react";
import type { Tone } from "../tone.js";

export interface StatProps {
  label: ReactNode;
  /** Already formatted (rounded, units). */
  value: ReactNode;
  /** Change vs a reference, already formatted with its sign, e.g. "+0.4 vs v3". */
  delta?: ReactNode;
  /** Colours the delta. Use good/crit only for a verdict. */
  tone?: Tone;
  anchor?: string;
  highlight?: boolean;
}

export function Stat({ label, value, delta, tone = "neutral", anchor, highlight = false }: StatProps) {
  return (
    <div className={`mye-stat${highlight ? " is-new" : ""}`} data-anchor={anchor}>
      <span className="mye-stat-label">{label}</span>
      <b className="mye-stat-value">{value}</b>
      {delta ? (
        <span className="mye-stat-delta" data-tone={tone}>
          {delta}
        </span>
      ) : null}
    </div>
  );
}

/** Row of Stat items sharing hairline dividers. */
export function StatGroup({ children }: { children: ReactNode }) {
  return <div className="mye-stats">{children}</div>;
}
