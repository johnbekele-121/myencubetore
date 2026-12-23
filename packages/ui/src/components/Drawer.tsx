import { useId, type ReactNode } from "react";
import { Button } from "./Button.js";
import { Icon } from "./Icon.js";
import { ModalShell } from "./ModalShell.js";

export interface DrawerProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  /** "right" | "left" side panel, or "bottom" sheet (phones). */
  side?: "right" | "left" | "bottom";
  children?: ReactNode;
  footer?: ReactNode;
}

/** Side panel or bottom sheet on the native <dialog>. Same focus and Esc behaviour as Dialog; backdrop click closes. */
export function Drawer({ open, onClose, title, side = "right", children, footer }: DrawerProps) {
  const titleId = useId();
  return (
    <ModalShell open={open} onClose={onClose} labelledBy={titleId} className="mye-drawer" dismissOnBackdrop data={{ "data-side": side }}>
      <div className="mye-drawer-box">
        <header className="mye-drawer-head">
          <h2 id={titleId} className="mye-drawer-title">
            {title}
          </h2>
          <Button variant="ghost" iconOnly aria-label="Close" onClick={onClose}>
            <Icon name="x" />
          </Button>
        </header>
        <div className="mye-drawer-body">{children}</div>
        {footer ? <div className="mye-drawer-foot">{footer}</div> : null}
      </div>
    </ModalShell>
  );
}

export { Drawer as Sheet };
