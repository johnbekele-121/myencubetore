import type { HTMLAttributes } from "react";

export interface ToolbarProps extends HTMLAttributes<HTMLDivElement> {
  /** Accessible name of the control group. */
  label: string;
}

/** Wrapping row of filters and actions above a table or list. A labelled group; every control stays in the tab order. */
export function Toolbar({ label, className = "", children, ...rest }: ToolbarProps) {
  return (
    <div role="group" aria-label={label} className={`mye-toolbar ${className}`.trim()} {...rest}>
      {children}
    </div>
  );
}

/** Pushes the following toolbar items to the far end. */
export function ToolbarSpacer() {
  return <span className="mye-toolbar-spacer" aria-hidden="true" />;
}
