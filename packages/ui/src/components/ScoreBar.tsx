import type { CSSProperties } from "react";
import { toneFor } from "../tone.js";

export interface ScoreBarProps {
  /** Engine-computed score. */
  value: number;
  max?: number;
  /** Gate marker position, same scale as value. */
  gate?: number;
  label: string;
  showValue?: boolean;
  /** Text for the number beside the bar, already formatted (default: one decimal). */
  valueText?: string;
}

/** Bar width is computed in CSS from --v/--max: the client does no score arithmetic. */
export function ScoreBar({ value, max = 10, gate, label, showValue = true, valueText }: ScoreBarProps) {
  const style = { "--v": value, "--max": max, ...(gate !== undefined ? { "--gate": gate } : {}) } as CSSProperties;
  return (
    <div className="mye-score" data-tone={toneFor(value)} style={style}>
      <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={max} aria-valuenow={value} className="mye-score-track">
        <span className="mye-score-fill" />
        {gate !== undefined ? <span className="mye-score-gate" title={`Gate ${gate}`} /> : null}
      </div>
      {showValue ? <b className="mye-score-num">{valueText ?? value.toFixed(1)}</b> : null}
    </div>
  );
}
