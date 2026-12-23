import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Icon } from "./Icon.js";

export interface ToastInput {
  message: string;
  tone?: "good" | "warn" | "crit" | "neutral";
  /** ms; 0 = sticky. Default 5000, except error (crit) toasts, which stay until dismissed. */
  durationMs?: number;
}
interface ToastItem extends ToastInput {
  id: number;
}
interface ToastApi {
  push: (t: ToastInput) => void;
  dismiss: (id: number) => void;
}

const Ctx = createContext<ToastApi | null>(null);
const MAX_TOASTS = 4;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const seq = useRef(0);
  const dismiss = useCallback((id: number) => setItems((l) => l.filter((t) => t.id !== id)), []);
  const push = useCallback((t: ToastInput) => {
    seq.current += 1;
    const id = seq.current;
    setItems((l) => [...l, { ...t, id }].slice(-MAX_TOASTS));
  }, []);
  const api = useMemo(() => ({ push, dismiss }), [push, dismiss]);
  return (
    <Ctx.Provider value={api}>
      {children}
      <div className="mye-toasts" role="region" aria-label="Notifications">
        {items.map((t) => (
          <ToastView key={t.id} item={t} onDone={dismiss} />
        ))}
      </div>
    </Ctx.Provider>
  );
}

function ToastView({ item, onDone }: { item: ToastItem; onDone: (id: number) => void }) {
  const tone = item.tone ?? "neutral";
  // Error toasts stay until dismissed unless the caller asks for a duration.
  const ms = item.durationMs ?? (tone === "crit" ? 0 : 5000);
  useEffect(() => {
    if (!ms) return;
    const t = setTimeout(() => onDone(item.id), ms);
    return () => clearTimeout(t);
  }, [ms, item.id, onDone]);
  return (
    <div className="mye-toast" data-tone={tone} role={tone === "crit" ? "alert" : "status"}>
      <span className="mye-toast-msg">{item.message}</span>
      <button type="button" className="mye-toast-x" aria-label="Dismiss notification" onClick={() => onDone(item.id)}>
        <Icon name="x" />
      </button>
    </div>
  );
}

export function useToast(): ToastApi {
  const api = useContext(Ctx);
  if (!api) throw new Error("useToast must be used inside <ToastProvider>");
  return api;
}
