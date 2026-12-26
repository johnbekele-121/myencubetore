import { useCallback, useRef, useState, type InputHTMLAttributes, type ReactNode } from "react";
import { Link } from "react-router-dom";
import type { Stage, StageState } from "@mye/contracts";
import { Banner, Button, ErrorState, Icon, Input, PageHeader, Skeleton, StatusDot } from "@mye/ui";
import { ApiError, api } from "../../api/client";
import { anchorProps } from "../../anchors";
import { fmt } from "../report/parts";
import { coverageText, VERDICT_LABEL, VERDICT_TONE } from "../../lib/verdict";
import { onStageChanged } from "../../state/invalidate";
import { useQuery } from "../../state/useQuery";
import "./stages.css";

export const STAGE_LABEL: Record<Stage, string> = { dd: "Due diligence", prototype: "Prototype", plan: "Build plan", launch: "Launch" };
const ORDER: Stage[] = ["dd", "prototype", "plan", "launch"];
export const stageAtLeast = (s: Stage, min: Stage): boolean => ORDER.indexOf(s) >= ORDER.indexOf(min);
export const nextStage = (s: Stage): Stage | undefined => ORDER[ORDER.indexOf(s) + 1];

/** Whether the idea has reached `min`; true while the state is still loading so buttons don't flicker. */
export function useStageReached(ideaId: string, min: Stage): boolean {
  const q = useQuery(`stages:${ideaId}:state`, (signal) => api.stages.state(ideaId, { signal }));
  return !q.data || ORDER.indexOf(q.data.stage) >= ORDER.indexOf(min);
}

/** A number input that lets the user clear and retype; the value is clamped on blur, not per keystroke. */
export function IntInput({ value, min, max, onChange, ...rest }: { value: number; min: number; max: number; onChange: (n: number) => void } & Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "min" | "max" | "type">) {
  const [text, setText] = useState(String(value));
  const clamp = (raw: string) => Math.min(max, Math.max(min, Math.trunc(Number(raw)) || min));
  return (
    <Input
      {...rest}
      type="number"
      min={min}
      max={max}
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        const n = Number(e.target.value);
        if (e.target.value.trim() !== "" && Number.isInteger(n) && n >= min && n <= max) onChange(n);
      }}
      onBlur={() => {
        const n = clamp(text);
        setText(String(n));
        onChange(n);
      }}
    />
  );
}

export interface Problem {
  text: string;
  lines: string[];
  settings?: boolean;
}

/** Fixed texts per status; server messages (violations) go in `lines`. Everything is rendered as plain text. */
export function problemOf(e: unknown, fallback = "Something went wrong."): Problem {
  if (!(e instanceof ApiError)) return { text: fallback, lines: [] };
  const lines = e.messages;
  switch (e.status) {
    case 0:
      return { text: "Could not reach the server.", lines };
    case 400:
    case 422:
      return { text: "The server rejected these values.", lines: lines.length ? lines : [e.error] };
    case 409:
      return /already running/i.test(e.error) ? { text: "A generation for this idea is already running. Wait for it to finish.", lines: [] } : { text: `Not possible right now: ${e.error}`, lines };
    case 429:
      return { text: "The daily token budget is reached. Try again later or raise the limit in Settings.", lines: [], settings: true };
    case 501:
      return { text: "This is not available yet.", lines: [] };
    case 502:
      return { text: "The generator failed or returned an invalid result. Try again.", lines };
    case 503:
      return { text: "No model provider is available. Add or fix one in Settings.", lines: [], settings: true };
    case 504:
      return { text: "Generation timed out. Try again.", lines: [] };
    default:
      return { text: e.error || fallback, lines };
  }
}

export function ProblemView({ problem }: { problem: Problem | null }) {
  if (!problem) return null;
  return (
    <div className="st-err" role="alert">
      <p className="st-err-text">
        <Icon name="alert-circle" />
        {problem.text}
      </p>
      {problem.lines.length ? (
        <ul>
          {problem.lines.map((l, i) => (
            <li key={i}>{l}</li>
          ))}
        </ul>
      ) : null}
      {problem.settings ? <Link to="/settings">Open Settings</Link> : null}
    </div>
  );
}

/** One async action with a double-submit guard. */
export function useAction<A extends unknown[]>(fn: (...a: A) => Promise<unknown>, onDone?: () => void) {
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const busy = useRef(false);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const doneRef = useRef(onDone);
  doneRef.current = onDone;
  const run = useCallback(async (...a: A): Promise<boolean> => {
    if (busy.current) return false;
    busy.current = true;
    setPending(true);
    setProblem(null);
    try {
      await fnRef.current(...a);
      doneRef.current?.();
      return true;
    } catch (e) {
      setProblem(problemOf(e));
      return false;
    } finally {
      busy.current = false;
      setPending(false);
    }
  }, []);
  return { run, pending, problem };
}

/** Kept for callers outside this folder; the shared helper lives in state/invalidate.ts. */
export const refreshArtefacts = onStageChanged;

/**
 * Guards a stage editor against a lost update. The API stores PUTs without a base-version check, so the client
 * remembers the artefact version the editor opened on, re-reads the artefact before saving and, when it moved on
 * (regenerated elsewhere, another tab), asks for an explicit overwrite instead of silently replacing it.
 */
export function useEditGuard<T extends { version: number }>(current: number | undefined, fetchLatest: () => Promise<T | undefined>, publish: (latest: T) => void) {
  const [base, setBase] = useState<number | null>(null);
  const [conflict, setConflict] = useState(false);
  const [checking, setChecking] = useState(false);
  const busy = useRef(false);
  const open = useCallback(() => {
    setBase(current ?? null);
    setConflict(false);
  }, [current]);
  const stale = base !== null && ((current !== undefined && current !== base) || conflict);
  /** Runs `save` unless the artefact changed since the editor opened and the user has not yet confirmed. */
  const guard = async (save: () => Promise<unknown> | void): Promise<void> => {
    if (busy.current) return;
    busy.current = true;
    setChecking(true);
    try {
      if (!stale) {
        try {
          const latest = await fetchLatest();
          if (latest && base !== null && latest.version !== base) {
            publish(latest);
            setConflict(true);
            return;
          }
        } catch {
          // cannot verify: let the save itself report any failure
        }
      }
      await save();
    } finally {
      busy.current = false;
      setChecking(false);
    }
  };
  return { open, stale, checking, guard, base };
}

export function ChangedBanner({ kind, base, current, onReload }: { kind: string; base: number | null; current: number | undefined; onReload: () => void }) {
  return (
    <Banner
      tone="warn"
      action={
        <Button size="sm" onClick={onReload}>
          Discard my edits and reload
        </Button>
      }
    >
      This {kind} changed on the server since you opened the editor (version {base ?? "?"}, now {current ?? "?"}). Saving will overwrite it.
    </Banner>
  );
}

/** What the latest artefact of this kind was built from, and a warning when a newer prototype or report exists. */
export function ArtifactBasis({ ideaId, kind, version }: { ideaId: string; kind: "prototype" | "plan"; version?: number }) {
  const q = useQuery(`stages:${ideaId}:state`, (signal) => api.stages.state(ideaId, { signal }));
  const info = q.data?.artifacts?.[kind];
  // The artefact's own version is the freshest; the state's basis only applies when it describes that same version.
  const v = version ?? info?.version;
  if (v === undefined) return null;
  const same = info !== undefined && info.version === v;
  const parts = same
    ? [
        info.basedOnPrototype !== undefined ? `prototype v${info.basedOnPrototype}` : "",
        info.basedOnReport !== undefined ? `report v${info.basedOnReport}` : "",
      ].filter(Boolean)
    : [];
  return (
    <>
      <p className="st-muted st-basis">{parts.length ? `Version ${v}, built from ${parts.join(" and ")}.` : `Version ${v}`}</p>
      {same && info.stale ? (
        <Banner tone="warn" role="status">
          A newer {kind === "plan" ? "prototype or report" : "report"} exists. Regenerate to bring this up to date.
        </Banner>
      ) : null}
    </>
  );
}

export function useStageState(ideaId: string) {
  return useQuery(`stages:${ideaId}:state`, (signal) => api.stages.state(ideaId, { signal }));
}

/**
 * PageHeader for a stage screen: the stage and gate as status, the artefact actions, and the move button.
 * The reasons that block the move and a refused move (409) are shown inline under the header.
 * `moveIsPrimary` is true when the artefact exists and nothing else on the screen is the main action.
 */
export function StageHeader({ ideaId, title, description, actions, moveIsPrimary = false }: { ideaId: string; title: string; description: string; actions?: ReactNode; moveIsPrimary?: boolean }) {
  const q = useStageState(ideaId);
  const state: StageState | undefined = q.data;
  const next = state ? nextStage(state.stage) : undefined;
  const move = useAction(async () => {
    if (next) await api.ideas.setStage(ideaId, next);
  }, () => refreshArtefacts(ideaId));
  const gate = state?.gate;
  return (
    <>
      <PageHeader
        title={title}
        description={
          state && gate ? (
            <span className="st-status">
              <StatusDot tone="accent">{`Stage: ${STAGE_LABEL[state.stage]}`}</StatusDot>
              {gate.overall !== undefined ? (
                <StatusDot tone={gate.verdict ? VERDICT_TONE[gate.verdict] : gate.passed ? "good" : "warn"}>{gate.verdict === "incomplete" && gate.assessed !== undefined && gate.total !== undefined
                  ? `Gate: Incomplete, ${coverageText(gate.assessed, gate.total)} (provisional overall ${fmt(gate.overall)})`
                  : `Gate: ${gate.verdict ? `${VERDICT_LABEL[gate.verdict]}, ` : ""}overall ${fmt(gate.overall)}${gate.threshold !== undefined ? ` of ${fmt(gate.threshold)} needed` : ""}`}</StatusDot>
              ) : null}
              {description}
            </span>
          ) : q.loading ? (
            <Skeleton width="16rem" height="1rem" />
          ) : (
            description
          )
        }
        actions={
          <>
            {actions}
            {next ? (
              <Button variant={moveIsPrimary && gate?.passed ? "primary" : "secondary"} loading={move.pending} onClick={() => void move.run()} {...anchorProps("btn", "move-stage")}>
                {`Move to ${STAGE_LABEL[next]}`}
              </Button>
            ) : null}
          </>
        }
      />
      {!q.loading && !state ? <ErrorState title="Could not load the stage" message={q.error?.message ?? ""} onRetry={q.refetch} /> : null}
      {state && next && gate && gate.reasons.length ? (
        <Banner tone="warn" role="status">
          <p>Blocking the move to {STAGE_LABEL[next]}:</p>
          <ul className="st-banner-list">
            {gate.reasons.map((r, i) => (
              <li key={i}>{r}</li>
            ))}
          </ul>
        </Banner>
      ) : null}
      {state && !next ? <p className="st-note">Final stage.</p> : null}
      <ProblemView problem={move.problem} />
    </>
  );
}

/** The stage is not reached yet: say why and where to unlock it, instead of a disabled button. */
export function LockedNotice({ ideaId, stage, verb = "Generating" }: { ideaId: string; stage: Stage; verb?: string }) {
  return (
    <div className="st-locked" role="status">
      <Icon name="lock" />
      <div>
        <p>{verb} opens once the idea reaches the {STAGE_LABEL[stage]} stage.</p>
        <p className="st-muted">Review the due diligence and approve it from the report to unlock this stage.</p>
        <Link to={`/ideas/${ideaId}/report`}>Open the report</Link>
      </div>
    </div>
  );
}

/** Edit mode footer: stays at the bottom of the screen while the form scrolls. */
export function SaveBar({ children }: { children: ReactNode }) {
  return <div className="st-savebar">{children}</div>;
}

export function StageSkeleton() {
  return (
    <div className="st-doc" aria-busy="true">
      <Skeleton lines={4} />
    </div>
  );
}

/** Lines of a textarea <-> string[] (blank lines dropped, bounded). */
export const toLines = (s: string, max: number): string[] => s.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, max);

export const GENERATING = "Generating with the deep model tier. This can take up to a minute.";
