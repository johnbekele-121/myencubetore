import { cloneElement, useId, useState, type ReactElement, type ReactNode } from "react";

export interface TooltipProps {
  /** Short plain text. Supplementary only: never the sole place a fact appears. */
  content: ReactNode;
  /** One focusable element (button, link). It gets aria-describedby. */
  children: ReactElement<Record<string, unknown>>;
}

/** CSS tooltip shown on hover and keyboard focus; Esc dismisses it. */
export function Tooltip({ content, children }: TooltipProps) {
  const id = useId();
  const [dismissed, setDismissed] = useState(false);
  const existing = children.props["aria-describedby"] as string | undefined;
  return (
    <span
      className="mye-tip"
      data-dismissed={dismissed ? "true" : undefined}
      onMouseLeave={() => setDismissed(false)}
      onBlur={() => setDismissed(false)}
      onKeyDown={(e) => {
        if (e.key === "Escape") setDismissed(true);
      }}
    >
      {cloneElement(children, { "aria-describedby": [existing, id].filter(Boolean).join(" ") })}
      <span role="tooltip" id={id} className="mye-tip-body">
        {content}
      </span>
    </span>
  );
}
