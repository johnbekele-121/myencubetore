import type { HTMLAttributes, ReactNode } from "react";
import type { Tone } from "../tone.js";

export interface StatusDotProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: Tone | "accent";
  /** Subtle pulse, for a running state. */
  pulse?: boolean;
  /** The label carries the meaning; the dot never stands alone. */
  children: ReactNode;
}

/** Dot plus label: the one way to show state (verdict, grounding, run). */
export function StatusDot({ tone = "neutral", pulse = false, children, className = "", ...rest }: StatusDotProps) {
  return (
    <span className={`mye-status ${className}`.trim()} data-tone={tone} data-pulse={pulse ? "true" : undefined} {...rest}>
      <i className="mye-status-dot" aria-hidden="true" />
      {children}
    </span>
  );
}
