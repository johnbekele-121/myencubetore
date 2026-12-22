// Agent-cursor executor: runs navigator `ui.action` steps against `[data-anchor]` elements.
// Pure DOM + hooks (no React) so it is testable. Order per step: find anchor -> scroll -> move cursor -> highlight
// -> (confirm when requiresConfirm) -> act. Nothing is acted on before the user allows a requiresConfirm step.
import { isAnchor, type UiAction } from "@mye/contracts";
import { anchorWrites, isRefusedAnchor } from "../../../anchors/writes";

/** Hard cap on steps per turn. */
export const MAX_STEPS = 12;

export type StepStatus = "pending" | "running" | "confirm" | "done" | "skipped" | "missing" | "failed" | "stopped";

export interface StepTimings {
  /** Cursor travel time (0 under reduced motion). */
  travelMs: number;
  /** Highlight time before acting. */
  settleMs: number;
  /** Pause between steps. */
  gapMs: number;
  /** How long to wait for an anchor to appear (e.g. after a route change). */
  waitMs: number;
}

export const DEFAULT_TIMINGS: StepTimings = { travelMs: 450, settleMs: 350, gapMs: 250, waitMs: 2000 };

export interface ExecutorHooks {
  /** Viewport rect of the element the cursor should sit on; null hides the cursor. */
  moveCursor(rect: { left: number; top: number; width: number; height: number } | null): void;
  /** Resolves true when the user clicked Allow, false on Skip. Must resolve false when `signal` aborts. */
  confirm(action: UiAction, signal: AbortSignal): Promise<boolean>;
  onStep(step: number, status: StepStatus, note?: string): void;
  reducedMotion?: boolean;
  timings?: Partial<StepTimings>;
  /** Test seam. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  root?: ParentNode;
}

export interface StepResult {
  step: number;
  label: string;
  status: StepStatus;
  note?: string;
}

const defaultSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (ms <= 0 || signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

export const prefersReducedMotion = (): boolean => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Sorted, de-duplicated by step, at most MAX_STEPS. */
export function planSteps(actions: readonly UiAction[]): UiAction[] {
  const seen = new Set<number>();
  const out: UiAction[] = [];
  for (const a of [...actions].sort((x, y) => x.step - y.step)) {
    if (seen.has(a.step)) continue;
    seen.add(a.step);
    out.push(a);
  }
  return out.slice(0, MAX_STEPS);
}

async function findAnchor(root: ParentNode, anchor: string, waitMs: number, signal: AbortSignal, sleep: NonNullable<ExecutorHooks["sleep"]>): Promise<HTMLElement | null> {
  // `anchor` already matched ANCHOR_RE (no quotes or brackets), so it is safe inside the attribute selector.
  const look = () => root.querySelector<HTMLElement>(`[data-anchor="${anchor}"]`);
  let el = look();
  for (let waited = 0; !el && waited < waitMs && !signal.aborted; waited += 50) {
    await sleep(50, signal);
    el = look();
  }
  return el;
}

function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

/** Performs the action; returns a note on failure, undefined on success. */
function perform(a: UiAction, el: HTMLElement): string | undefined {
  switch (a.kind) {
    case "navigate":
    case "click": {
      if ((el as HTMLButtonElement).disabled) return "target is disabled";
      el.click();
      return undefined;
    }
    case "focus":
      el.focus();
      return undefined;
    case "type": {
      const field = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el : el.querySelector<HTMLInputElement | HTMLTextAreaElement>("input, textarea");
      if (!field) return "target is not a text field";
      if (field.disabled || field.readOnly) return "field is not editable";
      field.focus();
      setNativeValue(field, (a.text ?? "").slice(0, 4000));
      return undefined;
    }
    case "select": {
      if (el instanceof HTMLSelectElement) {
        const value = a.value ?? "";
        if (!Array.from(el.options).some((o) => o.value === value)) return "no such option";
        el.value = value;
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return undefined;
      }
      if ((el as HTMLButtonElement).disabled) return "target is disabled";
      el.click(); // chips, tabs and cards select by click
      return undefined;
    }
  }
}

/** Runs the plan sequentially. Never throws; every step ends with a status. */
export async function runSteps(actions: readonly UiAction[], hooks: ExecutorHooks, signal: AbortSignal): Promise<StepResult[]> {
  const reduced = hooks.reducedMotion ?? prefersReducedMotion();
  const t: StepTimings = { ...DEFAULT_TIMINGS, ...hooks.timings, ...(reduced ? { travelMs: 0 } : {}) };
  const sleep = hooks.sleep ?? defaultSleep;
  const root = hooks.root ?? document;
  const plan = planSteps(actions);
  const results: StepResult[] = [];
  const report = (a: UiAction, status: StepStatus, note?: string) => {
    results.push({ step: a.step, label: a.label, status, ...(note ? { note } : {}) });
    hooks.onStep(a.step, status, note);
  };

  for (let i = 0; i < plan.length; i++) {
    const a = plan[i]!;
    if (signal.aborted) {
      report(a, "stopped");
      continue;
    }
    if (!isAnchor(a.anchor)) {
      report(a, "skipped", "invalid anchor");
      continue;
    }
    if (isRefusedAnchor(a.anchor)) {
      report(a, "skipped", "chat controls are not automated");
      continue;
    }
    hooks.onStep(a.step, "running");
    const el = await findAnchor(root, a.anchor, t.waitMs, signal, sleep);
    if (signal.aborted) {
      report(a, "stopped");
      continue;
    }
    if (!el) {
      report(a, "missing", `${a.anchor} is not on this page`);
      continue;
    }
    el.scrollIntoView?.({ block: "center", inline: "nearest", behavior: reduced ? "auto" : "smooth" });
    const r = el.getBoundingClientRect();
    hooks.moveCursor({ left: r.left, top: r.top, width: r.width, height: r.height });
    el.setAttribute("data-agent-target", "true");
    try {
      await sleep(t.travelMs, signal);
      await sleep(t.settleMs, signal);
      if (signal.aborted) {
        report(a, "stopped");
        continue;
      }
      // the server flag is not trusted on its own: writes always need the user's click
      if (a.requiresConfirm === true || anchorWrites(a.anchor, a.kind)) {
        hooks.onStep(a.step, "confirm");
        const allowed = await hooks.confirm(a, signal);
        if (signal.aborted) {
          report(a, "stopped");
          continue;
        }
        if (!allowed) {
          report(a, "skipped", "skipped by you");
          continue;
        }
      }
      const failure = perform(a, el);
      if (failure) report(a, "failed", failure);
      else report(a, "done");
    } finally {
      el.removeAttribute("data-agent-target");
    }
    if (i < plan.length - 1) await sleep(t.gapMs, signal);
  }
  hooks.moveCursor(null);
  return results;
}
