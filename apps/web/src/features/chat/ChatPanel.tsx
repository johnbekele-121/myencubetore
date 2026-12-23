import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChatMessage, ChatMode } from "@mye/contracts";
import { Button, Icon, Kbd, Menu, SegmentedControl, Select, Spinner, StatusDot, Textarea } from "@mye/ui";
import { api, ApiError, type PersonaCard } from "../../api/client";
import { anchorProps, useAnchor } from "../../anchors";
import { personaList, useRun } from "../../state/runStore";
import { useDraft } from "../../state/useDraft";
import { useIdeas } from "../../state/ideas";
import { invalidate, useQuery } from "../../state/useQuery";
import { useUrlParam } from "../../state/useUrlState";
import { clearTurn, loadSessions, loadTurn, saveSessions, saveTurn, type StoredTurn } from "./persist";
import { ConfirmCard, CursorOverlay, useAgentCursor } from "./cursor/useAgentCursor";
import type { ExecutorHooks } from "./cursor/executor";
import { buildTurnRequest, MAX_MESSAGE_CHARS, MODES, PROMPTS } from "./request";
import { LiveAgent, SavedMessage, Suggestions, UserBubble } from "./Transcript";
import "./chat.css";

interface Turn {
  turnId: string;
  sessionId: string;
  scope: string;
  mode: ChatMode;
  sent: string;
  /** Saved messages were reloaded after the run ended: the live view gives way to them. */
  settled: boolean;
}

export interface ChatPanelProps {
  ideaId: string | undefined;
  onClose(): void;
  /** Panel is visible. Plans only start while open; a pending confirm asks to be shown. Default true. */
  open?: boolean;
  onRequestOpen?(): void;
  /** Test seam: executor timings. */
  executor?: Pick<ExecutorHooks, "timings" | "reducedMotion" | "sleep">;
}

const scopeOf = (ideaId: string | undefined) => ideaId ?? "";

function busyMessage(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 409) return "This session already has a turn in progress. Wait for it to finish, or cancel it.";
    if (e.status === 429) return "Too many chat turns, or the daily budget is reached. Try again later.";
    if (e.status === 503 || e.status === 502) return "The agents are unavailable right now. Try again in a moment.";
    return [e.error, ...e.messages].join(": ");
  }
  return "Could not send the message";
}

const STEP_TONE = { pending: "neutral", running: "accent", confirm: "warn", done: "good", skipped: "neutral", missing: "crit", failed: "crit", stopped: "neutral" } as const;

function StepList({ cursor }: { cursor: ReturnType<typeof useAgentCursor> }) {
  const stopAnchor = useAnchor("btn", "chat-stop-steps");
  if (cursor.actions.length === 0) return null;
  return (
    <section className="chat-aside" aria-label="Navigator steps">
      <div className="chat-row">
        <h3>Navigator steps</h3>
        {cursor.running ? (
          <Button size="sm" variant="danger" onClick={cursor.stop} {...stopAnchor}>
            Stop
          </Button>
        ) : null}
      </div>
      <ol>
        {cursor.actions.map((a) => {
          const st = cursor.statuses[a.step];
          const status = st?.status ?? "pending";
          return (
            <li key={a.step} data-status={status}>
              <StatusDot tone={STEP_TONE[status]} pulse={status === "running"}>
                {a.label}
              </StatusDot>{" "}
              <em className="chat-muted">{status}</em>
              {st?.note ? <span className="chat-muted"> ({st.note})</span> : null}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

export function ChatPanel({ ideaId, onClose, open = true, onRequestOpen, executor }: ChatPanelProps) {
  const routeScope = scopeOf(ideaId);
  // session pointer per idea: sessionStorage + ?session= (the URL wins on load), so a refresh reattaches to the conversation
  const [sessionParam, setSessionParam] = useUrlParam("session", "", { replace: true });
  const [sessions, setSessions] = useState<Record<string, string>>(() => {
    const stored = loadSessions();
    return sessionParam ? { ...stored, [routeScope]: sessionParam } : stored;
  });
  // a turn that was running when the page went away: shown as interrupted (the server may have finished it)
  const [interrupted, setInterrupted] = useState<StoredTurn | null>(() => {
    const t = loadTurn();
    return t && t.scope === routeScope ? t : null;
  });
  const [turn, setTurn] = useState<Turn | null>(null);
  const [mode, setMode] = useState<ChatMode>("chat");
  const [persona, setPersona] = useState("");
  const [multi, setMulti] = useState<string[]>([]);
  const [text, setText, clearText] = useDraft(`chat:${routeScope || "none"}`);
  const [posting, setPosting] = useState(false);
  const [sendError, setSendError] = useState<string | undefined>();
  const [cancelError, setCancelError] = useState<string | undefined>();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loadError, setLoadError] = useState<string | undefined>();

  const run = useRun(turn?.turnId);
  const active = turn !== null && (run.phase === "connecting" || run.phase === "running");
  // a running turn keeps its conversation on screen even if the navigator moves to another idea's page
  const scope = turn && !turn.settled ? turn.scope : routeScope;
  const sessionId = turn && turn.scope === scope ? turn.sessionId : sessions[scope];
  const cursor = useAgentCursor(executor);
  const ideas = useIdeas();
  const ideaRaw = ideaId ? ideas.data?.find((i) => i.id === ideaId)?.raw : undefined;
  const logRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLTextAreaElement>(null);

  // keep sessionStorage and ?session= in step with the pointer of the current scope
  useEffect(() => {
    saveSessions(sessions);
  }, [sessions]);
  const synced = useRef<{ scope: string; value: string }>({ scope: routeScope, value: sessionParam });
  const mine = sessions[routeScope] ?? "";
  useEffect(() => {
    if (synced.current.scope !== routeScope) synced.current = { scope: routeScope, value: sessionParam };
    if (sessionParam !== synced.current.value) {
      // the URL changed (back/forward, pasted link)
      synced.current.value = sessionParam;
      if (!active)
        setSessions((s) => {
          const { [routeScope]: _drop, ...rest } = s;
          return sessionParam ? { ...rest, [routeScope]: sessionParam } : rest;
        });
    } else if (mine !== synced.current.value) {
      synced.current.value = mine;
      setSessionParam(mine);
    }
  }, [sessionParam, mine, routeScope]); // eslint-disable-line react-hooks/exhaustive-deps -- `active` and the setter are read at the moment the URL or pointer changes, not as triggers

  const personas = useQuery<PersonaCard[]>("personas", (signal) => api.personas.list({ signal }));
  const cards = personas.data ?? [];
  const previous = useQuery(ideaId ? `chat:sessions:${ideaId}` : null, (signal) => api.chat.sessions(ideaId, { signal }));

  /* ---- saved messages ---- */
  const loadSeq = useRef(0);
  const loadedId = useRef<string | undefined>(undefined);
  const loadSession = useCallback(async (id: string | undefined): Promise<boolean> => {
    const seq = ++loadSeq.current;
    // forget what was shown: a failed or emptied load must not make a later pick of the same session look "already loaded"
    loadedId.current = undefined;
    if (!id) {
      setMessages([]);
      setLoadError(undefined);
      return true;
    }
    try {
      const s = await api.chat.session(id);
      if (seq !== loadSeq.current) return false;
      loadedId.current = id;
      setMessages(s.messages);
      setLoadError(undefined);
      return true;
    } catch (e) {
      if (seq === loadSeq.current) setLoadError(e instanceof ApiError ? e.error : "Could not load the conversation");
      return false;
    }
  }, []);

  const turnLive = turn !== null && !turn.settled;
  const shownSession = turnLive ? undefined : sessionId;
  useEffect(() => {
    if (turnLive) return; // the turn effect reloads when the run ends
    if (shownSession && shownSession === loadedId.current) return;
    void loadSession(shownSession);
  }, [shownSession, turnLive, loadSession]);

  // run ended: reload saved messages, then let them replace the live view
  const terminal = run.phase === "done" || run.phase === "error";
  const turnId = turn?.turnId;
  const turnSession = turn?.sessionId;
  useEffect(() => {
    if (!turnId || !turnSession || !terminal) return;
    clearTurn(turnId);
    let live = true;
    void loadSession(turnSession).then((ok) => {
      if (!live) return;
      if (ok) setTurn((t) => (t && t.turnId === turnId ? { ...t, settled: true } : t));
    });
    return () => {
      live = false;
    };
  }, [turnId, turnSession, terminal, loadSession]);

  // navigator steps run once the turn is done (steps arrive over SSE, reordered by seq)
  const started = useRef<string | null>(null);
  const startCursor = cursor.start;
  useEffect(() => {
    if (!open || !turn || turn.mode !== "nav" || run.phase !== "done" || run.actions.length === 0 || started.current === turn.turnId) return;
    started.current = turn.turnId;
    startCursor(run.actions);
  }, [open, turn, run.phase, run.actions, startCursor]);

  // a confirm must be seen: bring the panel back if it was closed mid-plan
  const needsConfirm = cursor.pending !== null;
  useEffect(() => {
    if (needsConfirm && !open) onRequestOpen?.();
  }, [needsConfirm, open, onRequestOpen]);

  // scope change: a plan for another idea stops; a finished turn's suggestions and steps are stale
  const prevScope = useRef(routeScope);
  useEffect(() => {
    if (prevScope.current === routeScope) return;
    prevScope.current = routeScope;
    if (cursor.running) {
      // the navigator moving around (e.g. to the workspace) is part of its plan; landing on another idea is not
      if (routeScope !== "" && routeScope !== turn?.scope) cursor.stop();
      return;
    }
    if (turn?.settled) {
      setTurn(null);
      cursor.clear();
    }
  }, [routeScope]); // eslint-disable-line react-hooks/exhaustive-deps -- reacts to the route only; reads the current turn and cursor at that moment

  /* ---- actions ---- */
  const send = async () => {
    const message = text.trim();
    if (!message || message.length > MAX_MESSAGE_CHARS || active || posting || cursor.running) return;
    setPosting(true);
    setSendError(undefined);
    setCancelError(undefined);
    cursor.clear();
    try {
      const accepted = await api.chat.turn(buildTurnRequest({ mode, message, ideaId, sessionId: sessions[routeScope], persona, personas: multi }));
      const isNew = sessions[routeScope] !== accepted.sessionId;
      setSessions((s) => ({ ...s, [routeScope]: accepted.sessionId }));
      setTurn({ turnId: accepted.turnId, sessionId: accepted.sessionId, scope: routeScope, mode, sent: message, settled: false });
      saveTurn({ turnId: accepted.turnId, sessionId: accepted.sessionId, scope: routeScope, sent: message });
      setInterrupted(null);
      clearText();
      if (isNew && ideaId) invalidate(`chat:sessions:${ideaId}`);
    } catch (e) {
      setSendError(busyMessage(e));
    } finally {
      setPosting(false);
    }
  };

  const cancel = async () => {
    if (!turn) return;
    setCancelError(undefined);
    try {
      await api.runs.cancel(turn.turnId);
    } catch (e) {
      setCancelError(e instanceof Error ? e.message : "Cancel failed");
    }
  };

  const dismissInterrupted = () => {
    if (interrupted) clearTurn(interrupted.turnId);
    setInterrupted(null);
  };

  const pickSession = (id: string) => {
    if (active) return;
    cursor.clear();
    setTurn(null);
    dismissInterrupted();
    setSessions((s) => {
      const next = { ...s };
      if (id) next[routeScope] = id;
      else delete next[routeScope];
      return next;
    });
  };

  const toggleMulti = (id: string) => setMulti((m) => (m.includes(id) ? m.filter((x) => x !== id) : [...m, id]));

  const tooLong = text.length > MAX_MESSAGE_CHARS;
  const canSend = text.trim().length > 0 && !tooLong && !active && !posting && !cursor.running;
  const live = turn && !turn.settled ? turn : null;
  const patches = turn ? run.patches : [];
  const inputAnchor = useAnchor("btn", "chat-input");
  const sendAnchor = useAnchor("btn", "send-chat");
  const cancelAnchor = useAnchor("btn", "cancel-chat");
  const closeAnchor = useAnchor("btn", "close-chat");

  // the composer grows with its text; CSS max-height stops it at six lines
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    el.style.height = "auto";
    if (el.scrollHeight > 0) el.style.height = `${el.scrollHeight}px`;
  }, [text]);

  // keep the newest content in view while a turn streams
  const liveChars = turn ? personaList(run).reduce((n, p) => n + p.text.length, 0) : 0;
  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, liveChars, cursor.actions.length]);

  const personaLabel =
    mode === "agent"
      ? `Persona: ${cards.find((c) => c.id === persona)?.name ?? "Auto"}`
      : multi.length === 0
        ? "Personas: Auto"
        : `Personas: ${multi.length} selected`;
  const personaItems =
    mode === "agent"
      ? [{ id: "", name: "Auto (pick by topic)" }, ...cards.map((c) => ({ id: c.id, name: c.name }))].map((c) => ({
          id: `persona-${c.id || "auto"}`,
          label: c.name,
          ...(persona === c.id ? { icon: "check" as const } : {}),
          onSelect: () => setPersona(c.id),
        }))
      : cards.map((c) => ({
          id: `persona-${c.id}`,
          label: c.name,
          checked: multi.includes(c.id),
          onSelect: () => toggleMulti(c.id),
        }));

  const empty = messages.length === 0 && !live && !interrupted;

  return (
    <div className="chat" data-testid="chat-panel">
      <header className="chat-head">
        <div className="chat-head-text">
          <h2>Chat</h2>
          <span className="chat-idea">{ideaId ? (ideaRaw ?? "This idea") : "No idea selected"}</span>
        </div>
        <Button variant="ghost" size="sm" iconOnly onClick={onClose} aria-label="Close chat" {...closeAnchor}>
          <Icon name="x" />
        </Button>
      </header>

      <div className="chat-controls">
        <SegmentedControl
          label="Chat mode"
          value={mode}
          onChange={(id) => setMode(id as ChatMode)}
          options={MODES.map((m) => ({ id: m.id, label: m.label, title: m.hint, anchor: anchorProps("tab", `chat-mode-${m.id}`)["data-anchor"] }))}
        />
        <p className="chat-muted">{MODES.find((m) => m.id === mode)?.hint}</p>
        {mode === "agent" || mode === "multi" ? (
          <div className="chat-row">
            <Menu label={personaLabel} items={personaItems} size="sm" closeOnSelect={mode !== "multi"} />
            {mode === "multi" && multi.length > 0 ? (
              <Button variant="ghost" size="sm" onClick={() => setMulti([])}>
                Clear
              </Button>
            ) : null}
          </div>
        ) : null}
        {ideaId && (previous.data?.length ?? 0) > 0 ? (
          <Select aria-label="Session" value={sessions[routeScope] ?? ""} onChange={(e) => pickSession(e.target.value)} disabled={active}>
            <option value="">New session</option>
            {previous.data!.map((s) => (
              <option key={s.id} value={s.id}>
                {new Date(s.createdAt).toLocaleString()}
              </option>
            ))}
          </Select>
        ) : null}
      </div>

      <div className="chat-log" ref={logRef} role="log" aria-live="polite" aria-label="Conversation" tabIndex={0}>
        {loadError ? <p className="chat-error">{loadError}</p> : null}
        <ol>
          {messages.map((m) => (
            <SavedMessage key={m.id} m={m} cards={cards} />
          ))}
          {interrupted && !live ? <UserBubble text={interrupted.sent} /> : null}
          {live ? <UserBubble text={live.sent} /> : null}
          {live ? personaList(run).map((p) => <LiveAgent key={p.id} p={p} cards={cards} />) : null}
        </ol>
        {live && active && run.order.length === 0 ? <Spinner label="Waiting for the first answer" /> : null}
        {interrupted && !live ? (
          <div className="chat-notice" role="status" data-testid="chat-interrupted">
            <p>This turn was interrupted when the page reloaded. It may have finished on the server; the saved conversation above is up to date.</p>
            <Button size="sm" onClick={dismissInterrupted}>
              Dismiss
            </Button>
          </div>
        ) : null}
        {empty ? (
          <div className="chat-empty">
            <p className="chat-empty-title">{mode === "nav" ? "Ask the navigator to show you around" : "Ask about this idea"}</p>
            <ul className="chat-prompts" aria-label="Example prompts">
              {PROMPTS[mode].map((p) => (
                <li key={p}>
                  <button
                    type="button"
                    className="chat-prompt"
                    onClick={() => {
                      setText(p);
                      boxRef.current?.focus();
                    }}
                  >
                    {p}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {run.phase === "error" && run.error ? (
          <p className="chat-error" role="alert">
            {run.error.code === "cancelled" ? "Cancelled." : `The turn failed: ${run.error.message}`}
          </p>
        ) : null}
        {run.failed.length > 0 && run.phase === "done" ? <p className="chat-error">Failed: {run.failed.join(", ")}</p> : null}
        <Suggestions patches={patches} cards={cards} />
        <StepList cursor={cursor} />
      </div>
      {cursor.pending ? <ConfirmCard action={cursor.pending} onAnswer={cursor.answer} /> : null}

      <footer className="chat-compose">
        {sendError ? (
          <p className="chat-error" role="alert">
            {sendError}
          </p>
        ) : null}
        {cancelError ? <p className="chat-error">{cancelError}</p> : null}
        <div className="chat-input-row">
          <Textarea
            ref={boxRef}
            className="chat-input"
            rows={1}
            value={text}
            maxLength={MAX_MESSAGE_CHARS + 200}
            placeholder="Message"
            aria-label="Message"
            invalid={tooLong}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send();
              }
            }}
            {...inputAnchor}
          />
          {active ? (
            <Button variant="danger" onClick={() => void cancel()} {...cancelAnchor}>
              Cancel
            </Button>
          ) : null}
          <Button variant="primary" iconOnly disabled={!canSend} loading={posting} onClick={() => void send()} aria-label="Send" {...sendAnchor}>
            <Icon name="arrow-up" />
          </Button>
        </div>
        <div className="chat-row chat-foot">
          <span className={`chat-count${tooLong ? " is-over" : ""}`} aria-live="off">
            {text.length}/{MAX_MESSAGE_CHARS}
          </span>
          <span className="chat-spacer" />
          <span className="chat-keys">
            <Kbd>Enter</Kbd> send <Kbd>Shift</Kbd>+<Kbd>Enter</Kbd> new line
          </span>
        </div>
      </footer>
      <CursorOverlay rect={cursor.rect} />
    </div>
  );
}
