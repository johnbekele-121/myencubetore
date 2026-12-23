import type { HTMLAttributes, ReactNode } from "react";
import type { Tone } from "../tone.js";

export interface CardProps extends Omit<HTMLAttributes<HTMLElement>, "title"> {
  title?: ReactNode;
  /** Right side of the header (buttons, badges). */
  actions?: ReactNode;
  /** Full-border tint for verdicts only. */
  tone?: Tone;
  as?: "section" | "article" | "div";
}

/** Flat, bordered container for an independent object. Never nest cards. */
export function Card({ title, actions, tone = "neutral", as: Tag = "section", children, className = "", ...rest }: CardProps) {
  return (
    <Tag className={`mye-card ${className}`.trim()} data-tone={tone} {...rest}>
      {title !== undefined || actions !== undefined ? (
        <header className="mye-card-head">
          <h3 className="mye-card-title">{title}</h3>
          {actions ? <div className="mye-card-actions">{actions}</div> : null}
        </header>
      ) : null}
      {children}
    </Tag>
  );
}
