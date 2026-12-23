import { useId, type ReactNode } from "react";
import { ModalShell } from "./ModalShell.js";

export interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  /** Optional one-line context under the title; also the dialog's accessible description. */
  description?: ReactNode;
  children?: ReactNode;
  /** Buttons row. */
  footer?: ReactNode;
  /** Close on backdrop click. Default true; set false for confirmations that must be explicit. */
  dismissOnBackdrop?: boolean;
}

/** Modal dialog on the native <dialog> element: focus moves in, Tab stays inside, Esc closes, focus returns to the opener. */
export function Dialog({ open, onClose, title, description, children, footer, dismissOnBackdrop = true }: DialogProps) {
  const titleId = useId();
  const descId = useId();
  return (
    <ModalShell open={open} onClose={onClose} labelledBy={titleId} describedBy={description ? descId : undefined} className="mye-dialog" dismissOnBackdrop={dismissOnBackdrop}>
      <div className="mye-dialog-box">
        <h2 id={titleId} className="mye-dialog-title">
          {title}
        </h2>
        {description ? (
          <p id={descId} className="mye-dialog-desc">
            {description}
          </p>
        ) : null}
        <div className="mye-dialog-body">{children}</div>
        {footer ? <div className="mye-dialog-foot">{footer}</div> : null}
      </div>
    </ModalShell>
  );
}
