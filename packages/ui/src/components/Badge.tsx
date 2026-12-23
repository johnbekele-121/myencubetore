import type { HTMLAttributes, ReactNode } from "react";
import type { Tone } from "../tone.js";

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: Tone | "accent";
  /** Pulsing dot, for a running state. */
  live?: boolean;
  children: ReactNode;
}

/** Status or count label (sentence case). For a selectable filter or option use Chip. */
export function Badge({ tone = "neutral", live = false, children, className = "", ...rest }: BadgeProps) {
  return (
    <span className={`mye-badge ${className}`.trim()} data-tone={tone} data-live={live ? "true" : undefined} {...rest}>
      {live ? <i className="mye-badge-dot" aria-hidden="true" /> : null}
      {children}
    </span>
  );
}

/** @deprecated Alias of Badge, kept so older screens compile. Use Badge. */
export const Pill = Badge;
