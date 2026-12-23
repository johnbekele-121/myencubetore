import type { ReactNode } from "react";
import { Button } from "./Button.js";
import { Dialog } from "./Dialog.js";

export interface ConfirmDialogProps {
  open: boolean;
  title: ReactNode;
  /** What will happen, and whether it can be undone. */
  description?: ReactNode;
  children?: ReactNode;
  /** Names the action: "Delete document", not "OK". */
  confirmLabel: string;
  cancelLabel?: string;
  tone?: "default" | "danger";
  /** Disables both buttons and shows progress on confirm while the action runs. */
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/** In-page confirmation for destructive or agent-requested actions. Backdrop click never confirms or dismisses. */
export function ConfirmDialog({ open, title, description, children, confirmLabel, cancelLabel = "Cancel", tone = "default", busy = false, onConfirm, onCancel }: ConfirmDialogProps) {
  return (
    <Dialog
      open={open}
      onClose={busy ? () => undefined : onCancel}
      title={title}
      {...(description ? { description } : {})}
      dismissOnBackdrop={false}
      footer={
        <>
          <Button onClick={onCancel} disabled={busy} data-autofocus>
            {cancelLabel}
          </Button>
          <Button variant={tone === "danger" ? "danger" : "primary"} onClick={onConfirm} loading={busy}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      {children}
    </Dialog>
  );
}
