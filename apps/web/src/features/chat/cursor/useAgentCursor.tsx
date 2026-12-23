import { useCallback, useEffect, useRef, useState } from "react";
import type { UiAction } from "@mye/contracts";
import { Button, Icon } from "@mye/ui";
import { describeAction, useAnchor } from "../../../anchors";
import { planSteps, runSteps, type ExecutorHooks, type StepStatus } from "./executor";

export interface CursorRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface AgentCursor {
  actions: UiAction[];
  statuses: Record<number, { status: StepStatus; note?: string }>;
  running: boolean;
  rect: CursorRect | null;
  pending: UiAction | null;
  /** Starts a plan (ignored while one runs). */
  start(actions: readonly UiAction[]): void;
  /** Cancels the remaining steps. */
  stop(): void;
  /** Stops and forgets the plan (stale steps). */
  clear(): void;
  answer(allow: boolean): void;
}

/** Drives `runSteps` from React state. `hooks` lets tests inject timings. */
export function useAgentCursor(hooks: Pick<ExecutorHooks, "timings" | "reducedMotion" | "sleep"> = {}): AgentCursor {
  const [actions, setActions] = useState<UiAction[]>([]);
  const [statuses, setStatuses] = useState<AgentCursor["statuses"]>({});
  const [running, setRunning] = useState(false);
  const [rect, setRect] = useState<CursorRect | null>(null);
  const [pending, setPending] = useState<UiAction | null>(null);
  const ctl = useRef<AbortController | null>(null);
  const resolver = useRef<((allow: boolean) => void) | null>(null);
  const ctlRunning = useRef(false);
  const hooksRef = useRef(hooks);
  hooksRef.current = hooks;

  const answer = useCallback((allow: boolean) => {
    const r = resolver.current;
    resolver.current = null;
    r?.(allow);
    setPending(null);
  }, []);

  const stop = useCallback(() => {
    ctl.current?.abort();
    answer(false);
  }, [answer]);

  const clear = useCallback(() => {
    stop();
    setActions([]);
    setStatuses({});
  }, [stop]);

  const start = useCallback((list: readonly UiAction[]) => {
    if (ctlRunning.current) return;
    const plan = planSteps(list);
    if (plan.length === 0) return;
    const c = new AbortController();
    ctl.current = c;
    ctlRunning.current = true;
    setActions(plan);
    setStatuses(Object.fromEntries(plan.map((a) => [a.step, { status: "pending" as StepStatus }])));
    setRunning(true);
    void runSteps(
      plan,
      {
        ...hooksRef.current,
        moveCursor: (r) => setRect(r),
        confirm: (a, signal) =>
          new Promise<boolean>((resolve) => {
            resolver.current?.(false); // never two cards at once
            const onAbort = () => finish(false);
            const finish = (v: boolean) => {
              signal.removeEventListener("abort", onAbort);
              if (resolver.current === finish) resolver.current = null;
              resolve(v);
            };
            resolver.current = finish;
            signal.addEventListener("abort", onAbort, { once: true });
            setPending(a);
          }),
        onStep: (step, status, note) => setStatuses((s) => ({ ...s, [step]: { status, ...(note ? { note } : {}) } })),
      },
      c.signal,
    ).finally(() => {
      ctlRunning.current = false;
      setRunning(false);
      setRect(null);
      setPending(null);
    });
  }, []);
  useEffect(() => () => ctl.current?.abort(), []);

  return { actions, statuses, running, rect, pending, start, stop, clear, answer };
}

/** The visible agent cursor. Positioned by CSS transform; the transition is dropped under reduced motion (CSS). */
export function CursorOverlay({ rect }: { rect: CursorRect | null }) {
  if (!rect) return null;
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  return (
    <div className="agent-cursor" aria-hidden="true" data-testid="agent-cursor" style={{ transform: `translate(${Math.round(x)}px, ${Math.round(y)}px)` }}>
      <svg width="22" height="22" viewBox="0 0 22 22">
        <path d="M3 2 L3 17 L7.5 13 L10.5 20 L13 19 L10 12 L16 12 Z" />
      </svg>
    </div>
  );
}

/**
 * Asks before a step that writes. Says what will happen from the anchor and kind; the model's label is secondary
 * (rendered as text). Focus goes to Skip (the safe default), Escape skips, focus returns afterwards.
 */
export function ConfirmCard({ action, onAnswer }: { action: UiAction; onAnswer(allow: boolean): void }) {
  const allow = useAnchor("btn", "chat-allow");
  const skip = useAnchor("btn", "chat-skip");
  const skipRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    skipRef.current?.focus();
    return () => {
      const now = document.activeElement;
      // only give focus back if the step did not move it somewhere else
      if (prev && prev.isConnected && (now === document.body || now === null || now === skipRef.current)) prev.focus();
    };
  }, []);
  return (
    <div
      className="chat-confirm"
      role="alertdialog"
      aria-labelledby="chat-confirm-text"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onAnswer(false);
        }
      }}
    >
      <p className="chat-confirm-title">
        <Icon name="alert-triangle" />
        Confirmation needed
      </p>
      <p id="chat-confirm-text">
        <b>The navigator wants to: {describeAction(action)}</b>
      </p>
      <p className="chat-muted">Its description: {action.label}</p>
      <div className="chat-row">
        <Button variant="primary" size="sm" onClick={() => onAnswer(true)} {...allow}>
          Allow
        </Button>
        <Button size="sm" ref={skipRef} onClick={() => onAnswer(false)} {...skip}>
          Skip
        </Button>
      </div>
    </div>
  );
}
