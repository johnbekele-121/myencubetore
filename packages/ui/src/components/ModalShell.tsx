import { useEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export interface ModalShellProps {
  open: boolean;
  onClose: () => void;
  labelledBy: string;
  describedBy?: string | undefined;
  className: string;
  dismissOnBackdrop: boolean;
  data?: Record<`data-${string}`, string>;
  children: ReactNode;
}

/**
 * Native <dialog> opened with showModal(): the browser makes the rest of the page inert and traps focus.
 * We add Esc handling, Tab wrapping (for engines without a native trap), backdrop click and focus return.
 * Mounted only while open, so closed content costs nothing and state inside resets.
 */
export function ModalShell({ open, onClose, labelledBy, describedBy, className, dismissOnBackdrop, data, children }: ModalShellProps) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    if (!open) return;
    const el = ref.current;
    if (!el) return;
    const opener = document.activeElement;
    if (typeof el.showModal === "function") el.showModal();
    else el.setAttribute("open", "");
    const first = el.querySelector<HTMLElement>("[data-autofocus]") ?? el.querySelector<HTMLElement>(FOCUSABLE);
    (first ?? el).focus();
    return () => {
      if (typeof el.close === "function" && el.open) el.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, [open]);

  if (!open) return null;

  const onKeyDown = (e: KeyboardEvent<HTMLDialogElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key !== "Tab") return;
    const el = ref.current;
    const items = Array.from(el?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []);
    if (!items.length) {
      e.preventDefault();
      el?.focus();
      return;
    }
    const first = items[0] as HTMLElement;
    const last = items[items.length - 1] as HTMLElement;
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === el)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };

  return createPortal(
    <dialog
      ref={ref}
      className={className}
      aria-modal="true"
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onMouseDown={(e) => {
        if (dismissOnBackdrop && e.target === e.currentTarget) onClose();
      }}
      {...data}
    >
      {children}
    </dialog>,
    document.body,
  );
}
