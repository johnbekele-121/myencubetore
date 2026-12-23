import { useCallback, useEffect, useRef, useState } from "react";
import type { ChatMessage, ChatMode } from "@mye/contracts";
import { Button, Chip, Spinner } from "@mye/ui";
import { api, ApiError, type PersonaCard } from "../../api/client";
import { anchorProps, useAnchor } from "../../anchors";
import { personaList, useRun } from "../../state/runStore";
import { useDraft } from "../../state/useDraft";
import { invalidate, useQuery } from "../../state/useQuery";
import { useUrlParam } from "../../state/useUrlState";
import { clearTurn, loadSessions, loadTurn, saveSessions, saveTurn, type StoredTurn } from "./persist";
import { ConfirmCard, CursorOverlay, useAgentCursor } from "./cursor/useAgentCursor";
import type { ExecutorHooks } from "./cursor/executor";
import { buildTurnRequest, MAX_MESSAGE_CHARS, MODES } from "./request";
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

function StepList({ cursor }: { cursor: ReturnType<typeof useAgentCursor> }) {
  const stopAnchor = useAnchor("btn", "chat-stop-steps");
  if (cursor.actions.length === 0) return null;
  return (
    <section className="chat-steps" aria-label="Navigator steps">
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
          return (
            <li key={a.step} data-status={st?.status ?? "pending"}>
              <span>{a.label}</span> <em>{st?.status ?? "pending"}</em>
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

  // keep sessionStorage and ?session= in step with the pointer of the current scope
  useEffect(() => saveSessions(sessions), [sessions]);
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
  }, [sessionParam, mine, routeScope]); // eslint-disable-line react-hooks/exhaustive-deps

  const personas = useQuery<PersonaCard[]>("personas", (signal) => api.personas.list({ signal }));
  const cards = personas.data ?? [];
  const previous = useQuery(ideaId ? `chat:sessions:${ideaId}` : null, (signal) => api.chat.sessions(ideaId, { signal }));

  /* ---- saved messages ---- */
  const loadSeq = useRef(0);
  const loadedId = useRef<string | undefined>(undefined);
  const loadSession = useCallback(async (id: string | undefined): Promise<boolean> => {
    const seq = ++loadSeq.current;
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

  const shownSession = turn && !turn.settled ? undefined : sessionId;
  useEffect(() => {
    if (turn && !turn.settled) return; // the turn effect reloads when the run ends
    if (shownSession && shownSession === loadedId.current) return;
    void loadSession(shownSession);
  }, [shownSession, loadSession]); // eslint-disable-line react-hooks/exhaustive-deps

  // run ended: reload saved messages, then let them replace the live view
  const terminal = run.phase === "done" || run.phase === "error";
  const turnId = turn?.turnId;
  useEffect(() => {
    if (!turnId || !terminal) return;
    clearTurn(turnId);
    let live = true;
    const sid = turn!.sessionId;
    void loadSession(sid).then((ok) => {
      if (!live) return;
      if (ok) setTurn((t) => (t && t.turnId === turnId ? { ...t, settled: true } : t));
    });
    return () => {
      live = false;
    };
  }, [turnId, terminal]); // eslint-disable-line react-hooks/exhaustive-deps

  // navigator steps run once the turn is done (steps arrive over SSE, reordered by seq)
  const started = useRef<string | null>(null);
  useEffect(() => {
    if (!open || !turn || turn.mode !== "nav" || run.phase !== "done" || run.actions.length === 0 || started.current === turn.turnId) return;
    started.current = turn.turnId;
    cursor.start(run.actions);
  }, [turn, run.phase, run.actions, cursor]);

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
  }, [routeScope]); // eslint-disable-line react-hooks/exhaustive-deps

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

  return (
    <div className="chat" data-testid="chat-panel">
      <header className="chat-head">
        <h2>Chat</h2>
        {ideaId ? <span className="chat-idea" title={ideaId}>{ideaId}</span> : <span className="chat-muted">no idea selected</span>}
        <Button variant="ghost" size="sm" onClick={onClose} aria-label="Close chat" {...closeAnchor}>
          Close
        </Button>
      </header>

      <div className="chat-modes" role="group" aria-label="Chat mode">
        {MODES.map((m) => (
          <button key={m.id} type="button" className="chat-mode" aria-pressed={mode === m.id} title={m.hint} onClick={() => setMode(m.id)} {...anchorProps("tab", `chat-mode-${m.id}`)}>
            {m.label}
          </button>
        ))}
      </div>

      {mode === "agent" ? (
        <label className="chat-field">
          <span>Persona</span>
          <select value={persona} onChange={(e) => setPersona(e.target.value)}>
            <option value="">Auto (pick by topic)</option>
            {cards.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {mode === "multi" ? (
        <fieldset className="chat-field">
          <legend>Personas {multi.length === 0 ? "(auto)" : `(${multi.length})`}</legend>
          <div className="chat-chips">
            {cards.map((c) => (
              <Chip key={c.id} selected={multi.includes(c.id)} aria-pressed={multi.includes(c.id)} onClick={() => toggleMulti(c.id)}>
                {c.name}
              </Chip>
            ))}
          </div>
        </fieldset>
      ) : null}
      {mode === "nav" ? <p className="chat-muted">The navigator moves a cursor around the app. Anything that changes data asks you first.</p> : null}

      {ideaId && (previous.data?.length ?? 0) > 0 ? (
        <label className="chat-field">
          <span>Session</span>
          <select value={sessions[routeScope] ?? ""} onChange={(e) => pickSession(e.target.value)} disabled={active}>
            <option value="">New session</option>
            {previous.data!.map((s) => (
              <option key={s.id} value={s.id}>
                {new Date(s.createdAt).toLocaleString()} ({s.id.slice(-6)})
              </option>
            ))}
          </select>
        </label>
      ) : null}

      <div className="chat-log" role="log" aria-live="polite" aria-label="Conversation" tabIndex={0}>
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
          <div className="chat-error" role="status" data-testid="chat-interrupted">
            <p>This turn was interrupted when the page reloaded. It may have finished on the server; the saved conversation above is up to date.</p>
            <Button size="sm" onClick={dismissInterrupted}>
              Dismiss
            </Button>
          </div>
        ) : null}
        {messages.length === 0 && !live && !interrupted ? <p className="chat-muted">Ask about this idea, or pick a mode above.</p> : null}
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
        <textarea
          className="chat-input"
          rows={3}
          value={text}
          maxLength={MAX_MESSAGE_CHARS + 200}
          placeholder="Message"
          aria-label="Message"
          aria-invalid={tooLong || undefined}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              void send();
            }
          }}
          {...inputAnchor}
        />
        <div className="chat-row">
          <span className={`chat-count${tooLong ? " is-over" : ""}`} aria-live="off">
            {text.length}/{MAX_MESSAGE_CHARS}
          </span>
          <span className="chat-spacer" />
          {active ? (
            <Button variant="danger" size="sm" onClick={() => void cancel()} {...cancelAnchor}>
              Cancel
            </Button>
          ) : null}
          <Button variant="primary" size="sm" disabled={!canSend} loading={posting} onClick={() => void send()} {...sendAnchor}>
            Send
          </Button>
        </div>
      </footer>
      <CursorOverlay rect={cursor.rect} />
    </div>
  );
}
