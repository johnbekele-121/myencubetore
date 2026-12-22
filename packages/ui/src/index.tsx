import type { HTMLAttributes, ReactNode } from "react";

export type Tone = "good" | "warn" | "crit" | "neutral";

/** Score → tone, using the report gate bands (≥6.5 good, ≥5.5 warn). */
export const toneFor = (score: number): Tone => (score >= 6.5 ? "good" : score >= 5.5 ? "warn" : "crit");

export function Pill({ tone = "neutral", children }: { tone?: Tone; children: ReactNode }) {
  return (
    <span className="mye-pill" data-tone={tone}>
      {children}
    </span>
  );
}

export function Box({ children, className = "", ...rest }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={`mye-box ${className}`} {...rest}>
      {children}
    </div>
  );
}

export function Kpi({ value, label, isNew = false, anchor }: { value: ReactNode; label: ReactNode; isNew?: boolean; anchor?: string }) {
  return (
    <div className={`mye-kpi${isNew ? " is-new" : ""}`} data-anchor={anchor}>
      <b>{value}</b>
      <span>{label}</span>
    </div>
  );
}

export function Label({ children }: { children: ReactNode }) {
  return <p className="mye-label">{children}</p>;
}
