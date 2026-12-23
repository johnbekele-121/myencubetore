// Run store: a pure reducer fed by run events (already reordered/deduped by @mye/events), plus the `useRun` hook.
import { useEffect, useReducer } from "react";
import type { EventOf, RunEvent, UiAction } from "@mye/contracts";
import { subscribeRun } from "@mye/events";
import { api } from "../api/client";
import { pollRunStatus, type RunStatus } from "./pollRunStatus";

/** Streamed text kept per persona (chars, ~8 KB). */
export const MAX_TEXT_CHARS = 8 * 1024;
/** Tool calls kept per persona. */
export const MAX_TOOL_CALLS = 50;
/** Proposed patches kept per run. */
export const MAX_PATCHES = 50;
export const MAX_VERSIONS = 50;
/** Navigator steps kept per run (chat nav mode). */
export const MAX_ACTIONS = 12; // = executor MAX_STEPS

export type PersonaStatus = "queued" | "running" | "done" | "failed";

export interface ToolCallView {
  callId: string;
  tool: string;
  summary: string;
  state: "running" | "ok" | "failed";
  ms?: number;
}

export interface PersonaRun {
  id: string;
  status: PersonaStatus;
  /** Last MAX_TEXT_CHARS of streamed text. Render as text only. */
  text: string;
  /** True once older text was dropped. */
  textTruncated: boolean;
  /** Last MAX_TOOL_CALLS calls, oldest first. */
  tools: ToolCallView[];
  durationMs?: number;
  error?: string;
}

export interface ProposedPatch {
  persona: string;
  reason: string;
  ops: number;
  baseVersion: number;
}

export interface RunTotals {
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  /** false => show "cost unknown" */
  costKnown: boolean;
}

export type RunPhase = "idle" | "connecting" | "running" | "done" | "error";

export interface RunState {
  runId: string | null;
  phase: RunPhase;
  mode?: string;
  /** Persona ids in start order (as announced by run.started, then any late arrivals). */
  order: string[];
  personas: Record<string, PersonaRun>;
  patches: ProposedPatch[];
  /** `ui.action` steps (navigator), de-duplicated by step, ascending. */
  actions: UiAction[];
  versions: { version: number; overallBefore?: number; overallAfter: number; changed: string[] }[];
  totals?: RunTotals;
  failed: string[];
  rejected: { persona: string; error: string }[];
  error?: { code: string; message: string };
  lastSeq: number;
  /** Number of reconnect attempts since the last successful event. */
  reconnecting: number;
}

export const initialRunState = (runId: string | null = null): RunState => ({
  runId,
  phase: runId ? "connecting" : "idle",
  order: [],
  personas: {},
  patches: [],
  actions: [],
  versions: [],
  failed: [],
  rejected: [],
  lastSeq: -1,
  reconnecting: 0,
});

export type RunAction = { type: "reset"; runId: string | null } | { type: "event"; event: RunEvent } | { type: "reconnecting"; attempt: number };

const blank = (id: string, status: PersonaStatus): PersonaRun => ({ id, status, text: "", textTruncated: false, tools: [] });

function withPersona(s: RunState, id: string, fn: (p: PersonaRun) => PersonaRun, fallback: PersonaStatus = "running"): RunState {
  const cur = s.personas[id] ?? blank(id, fallback);
  return {
    ...s,
    order: s.personas[id] ? s.order : [...s.order, id],
    personas: { ...s.personas, [id]: fn(cur) },
  };
}

/** Appends, keeping the last MAX_TEXT_CHARS; never starts on a split surrogate pair. */
export function appendBounded(prev: string, delta: string): { text: string; truncated: boolean } {
  const joined = prev + delta;
  if (joined.length <= MAX_TEXT_CHARS) return { text: joined, truncated: false };
  let cut = joined.slice(joined.length - MAX_TEXT_CHARS);
  const first = cut.charCodeAt(0);
  if (first >= 0xdc00 && first <= 0xdfff) cut = cut.slice(1);
  return { text: cut, truncated: true };
}

export function runReducer(state: RunState, action: RunAction): RunState {
  if (action.type === "reset") return initialRunState(action.runId);
  if (action.type === "reconnecting") return { ...state, reconnecting: action.attempt };
  const e = action.event;
  if (state.runId !== null && e.runId !== state.runId) return state;
  // API-lane events (seq >= 1e6) must not move the run-lane cursor backwards or forwards past real run seqs.
  const s: RunState = { ...state, reconnecting: 0, lastSeq: e.seq < 1_000_000 ? Math.max(state.lastSeq, e.seq) : state.lastSeq };
  switch (e.type) {
    case "run.started": {
      const ev = e as EventOf<"run.started">;
      const personas = { ...s.personas };
      const order = [...s.order];
      for (const id of ev.agents) {
        if (!personas[id]) {
          personas[id] = blank(id, "queued");
          order.push(id);
        }
      }
      return { ...s, phase: "running", mode: ev.mode, order, personas };
    }
    case "agent.started": {
      const ev = e as EventOf<"agent.started">;
      return withPersona({ ...s, phase: s.phase === "connecting" ? "running" : s.phase }, ev.agentId, (p) => ({ ...p, status: "running" }));
    }
    case "agent.done": {
      const ev = e as EventOf<"agent.done">;
      const ok = ev.ok !== false;
      const next = withPersona(s, ev.agentId, (p) => ({
        ...p,
        status: ok ? "done" : "failed",
        durationMs: ev.durationMs,
        ...(ev.error !== undefined ? { error: ev.error } : {}),
      }));
      return ok || next.failed.includes(ev.agentId) ? next : { ...next, failed: [...next.failed, ev.agentId] };
    }
    case "tool.call": {
      const ev = e as EventOf<"tool.call">;
      return withPersona(s, ev.agentId, (p) => ({
        ...p,
        tools: [...p.tools, { callId: ev.callId, tool: ev.tool, summary: ev.summary, state: "running" as const }].slice(-MAX_TOOL_CALLS),
      }));
    }
    case "tool.result": {
      const ev = e as EventOf<"tool.result">;
      return withPersona(s, ev.agentId, (p) => ({
        ...p,
        tools: p.tools.map((t) => (t.callId === ev.callId ? { ...t, state: ev.ok ? ("ok" as const) : ("failed" as const), ms: ev.ms } : t)),
      }));
    }
    case "text.delta": {
      const ev = e as EventOf<"text.delta">;
      return withPersona(s, ev.agentId, (p) => {
        const { text, truncated } = appendBounded(p.text, ev.text);
        return { ...p, text, textTruncated: p.textTruncated || truncated };
      });
    }
    case "ui.action": {
      const ev = e as EventOf<"ui.action">;
      if (s.actions.some((a) => a.step === ev.action.step)) return s;
      return { ...s, actions: [...s.actions, ev.action].sort((a, b) => a.step - b.step).slice(0, MAX_ACTIONS) };
    }
    case "report.patch.proposed": {
      const ev = e as EventOf<"report.patch.proposed">;
      const p = ev.patch;
      return { ...s, patches: [...s.patches, { persona: p.author.id, reason: p.reason, ops: p.ops.length, baseVersion: p.baseVersion }].slice(-MAX_PATCHES) };
    }
    case "report.version.created": {
      const ev = e as EventOf<"report.version.created">;
      return {
        ...s,
        versions: [
          ...s.versions,
          { version: ev.version, ...(ev.overallBefore !== undefined ? { overallBefore: ev.overallBefore } : {}), overallAfter: ev.overallAfter, changed: ev.changed ?? [] },
        ].slice(-MAX_VERSIONS),
      };
    }
    case "run.done": {
      const ev = e as EventOf<"run.done">;
      const failed = ev.failed ?? [];
      const personas = { ...s.personas };
      for (const id of failed) if (personas[id]) personas[id] = { ...personas[id], status: "failed" };
      return {
        ...s,
        phase: "done",
        personas,
        failed: [...new Set([...s.failed, ...failed])],
        rejected: ev.rejected ?? [],
        totals: { tokensIn: ev.tokensIn, tokensOut: ev.tokensOut, costUsd: ev.costUsd, costKnown: ev.costKnown !== false },
      };
    }
    case "run.error": {
      const ev = e as EventOf<"run.error">;
      const personas = { ...s.personas };
      const failed = [...s.failed];
      for (const [id, p] of Object.entries(personas)) {
        if (p.status === "queued" || p.status === "running") {
          personas[id] = { ...p, status: "failed", error: ev.message };
          if (!failed.includes(id)) failed.push(id);
        }
      }
      return { ...s, phase: "error", personas, failed, error: { code: ev.code, message: ev.message } };
    }
    default:
      return s; // unknown types are ignored
  }
}

/** Ordered persona list for rendering. */
export const personaList = (s: RunState): PersonaRun[] => s.order.flatMap((id) => (s.personas[id] ? [s.personas[id]] : []));

const FALLBACK_SEQ = 999_999;
const syntheticError = (runId: string, code: string, message: string): RunEvent =>
  ({ runId, seq: FALLBACK_SEQ, ts: new Date().toISOString(), type: "run.error", code, message }) as RunEvent;

/**
 * Follow one run over SSE (reordered by seq, reconnects with Last-Event-ID via @mye/events).
 * `undefined` runId = idle. Aborts the stream on unmount or runId change.
 */
export function useRun(runId: string | undefined): RunState {
  const [state, dispatch] = useReducer(runReducer, runId ?? null, initialRunState);
  useEffect(() => {
    dispatch({ type: "reset", runId: runId ?? null });
    if (!runId) return;
    const ctl = new AbortController();
    void subscribeRun("", runId, {
      signal: ctl.signal,
      onEvent: (event) => dispatch({ type: "event", event }),
      onReconnect: ({ attempt }) => dispatch({ type: "reconnecting", attempt }),
      onFatal: () => {
        // The stream is gone for good (unknown run, rate limited out). Ask the status endpoint what happened.
        const unavailable = (): void => {
          if (ctl.signal.aborted) return;
          dispatch({ type: "event", event: syntheticError(runId, "internal", "This run is no longer available") });
        };
        const apply = (st: RunStatus): void => {
          if (ctl.signal.aborted) return;
          if (st.state === "done") {
            dispatch({
              type: "event",
              event: {
                runId,
                seq: FALLBACK_SEQ,
                ts: new Date().toISOString(),
                type: "run.done",
                tokensIn: st.tokensIn ?? 0,
                tokensOut: st.tokensOut ?? 0,
                costUsd: st.costUsd ?? 0,
                ...(st.costKnown !== undefined ? { costKnown: st.costKnown } : {}),
                ...(st.failed ? { failed: st.failed } : {}),
                ...(st.rejected ? { rejected: st.rejected } : {}),
              } as RunEvent,
            });
          } else if (st.state === "error") {
            dispatch({ type: "event", event: syntheticError(runId, st.error?.code ?? "internal", st.error?.message ?? "The run failed") });
          } else {
            // Still queued or running: stay in the running phase and poll with backoff (never "no longer available" while active).
            void pollRunStatus(runId, ctl.signal).then((end) => (end ? apply(end) : unavailable()));
          }
        };
        api.runs.status(runId, { signal: ctl.signal }).then(apply, unavailable);
      },
    }).catch(() => {
      /* subscribeRun retries internally; anything thrown here is an abort race */
    });
    return () => ctl.abort();
  }, [runId]);
  return state;
}
