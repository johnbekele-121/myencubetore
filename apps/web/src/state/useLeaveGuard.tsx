import { useEffect, useState, type ReactElement } from "react";
import { useNavigate } from "react-router-dom";
import { ConfirmDialog } from "@mye/ui";

export interface LeaveGuardText {
  title?: string;
  description?: string;
  confirmLabel?: string;
  cancelLabel?: string;
}

/**
 * Warn before leaving with unsaved edits: tab close or reload (`beforeunload`) and in-app link clicks (a confirm step).
 * The app uses `BrowserRouter` (not a data router), so `useBlocker` is unavailable; sidebar items and Links are anchors,
 * so a capture-phase click listener covers them. Render the returned element once in the screen.
 */
export function useLeaveGuard(dirty: boolean, text: LeaveGuardText = {}): ReactElement {
  const navigate = useNavigate();
  const [target, setTarget] = useState<string | null>(null);
  useEffect(() => {
    if (!dirty) return;
    const onUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as HTMLElement | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || a.target === "_blank" || a.origin !== window.location.origin) return;
      const to = a.pathname + a.search + a.hash;
      if (a.pathname === window.location.pathname && a.search === window.location.search) return;
      e.preventDefault();
      e.stopPropagation();
      setTarget(to);
    };
    window.addEventListener("beforeunload", onUnload);
    document.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("beforeunload", onUnload);
      document.removeEventListener("click", onClick, true);
    };
  }, [dirty]);
  return (
    <ConfirmDialog
      open={target !== null}
      title={text.title ?? "Discard changes?"}
      description={text.description ?? "You have unsaved changes. If you leave, they are lost."}
      confirmLabel={text.confirmLabel ?? "Discard changes"}
      cancelLabel={text.cancelLabel ?? "Keep editing"}
      tone="danger"
      onCancel={() => setTarget(null)}
      onConfirm={() => {
        const to = target;
        setTarget(null);
        if (to) navigate(to);
      }}
    />
  );
}
