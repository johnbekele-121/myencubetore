import { Avatar, StatusDot } from "@mye/ui";
import type { ChatMessage } from "@mye/contracts";
import type { PersonaCard } from "../../api/client";
import type { PersonaRun, ProposedPatch } from "../../state/runStore";
import { Markdown } from "./Markdown";

export interface Speaker {
  name: string;
  initials: string;
  color?: string;
}

export function speakerFor(id: string, cards: PersonaCard[]): Speaker {
  if (id === "assistant") return { name: "Assistant", initials: "AS" };
  if (id === "navigator") return { name: "Navigator", initials: "NV" };
  const c = cards.find((p) => p.id === id);
  return c ? { name: c.name, initials: c.initials, color: c.color } : { name: id, initials: id.slice(0, 2).toUpperCase() };
}

const YOU: Speaker = { name: "You", initials: "YO" };

/** Speaker label above each message: "You" or the persona's name. */
function SpeakerHead({ s, right }: { s: Speaker; right?: React.ReactNode }) {
  return (
    <div className="chat-who">
      {s === YOU ? null : <Avatar initials={s.initials} {...(s.color ? { color: s.color } : {})} size="sm" />}
      <b>{s.name}</b>
      {right}
    </div>
  );
}

/** A saved message. Assistant and persona text is markdown; the user's own text stays plain. */
export function SavedMessage({ m, cards }: { m: ChatMessage; cards: PersonaCard[] }) {
  const user = m.role === "user";
  const who: Speaker = user ? YOU : speakerFor(m.role === "persona" ? (m.personaId ?? "persona") : m.role, cards);
  const steps = m.actions?.length ?? 0;
  return (
    <li className="chat-msg" data-role={m.role}>
      <SpeakerHead s={who} right={steps ? <span className="chat-muted">{steps} {steps === 1 ? "step" : "steps"}</span> : null} />
      {user ? <p className="chat-text">{m.content}</p> : <Markdown text={m.content} />}
    </li>
  );
}

export function UserBubble({ text }: { text: string }) {
  return (
    <li className="chat-msg" data-role="user">
      <SpeakerHead s={YOU} />
      <p className="chat-text">{text}</p>
    </li>
  );
}

const TONE = { queued: "neutral", running: "accent", done: "good", failed: "crit" } as const;
const STATE_LABEL = { queued: "Queued", running: "Answering", done: "Done", failed: "Failed" } as const;

/** A streaming agent: live text, with its tool calls as one compact secondary row. */
export function LiveAgent({ p, cards }: { p: PersonaRun; cards: PersonaCard[] }) {
  const s = speakerFor(p.id, cards);
  const tools = [...new Set(p.tools.map((t) => t.tool))];
  return (
    <li className="chat-msg" data-role="live" data-agent={p.id}>
      <SpeakerHead
        s={s}
        right={
          <StatusDot tone={TONE[p.status]} pulse={p.status === "running"}>
            {STATE_LABEL[p.status]}
          </StatusDot>
        }
      />
      {tools.length > 0 ? (
        <details className="chat-tools">
          <summary>
            Used {tools[0]}
            {tools.length > 1 ? ` +${tools.length - 1}` : ""}…
          </summary>
          <ul>
            {p.tools.map((t) => (
              <li key={t.callId}>
                <code>{t.tool}</code> <span>{t.summary}</span> <em>{t.state}</em>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {p.textTruncated ? <p className="chat-muted">Earlier output trimmed</p> : null}
      {p.text ? <Markdown text={p.text} /> : <p className="chat-muted">{p.status === "running" ? "Thinking…" : "No output."}</p>}
      {p.error ? <p className="chat-error">{p.error}</p> : null}
    </li>
  );
}

/** Read-only: chat never writes the report. */
export function Suggestions({ patches, cards }: { patches: ProposedPatch[]; cards: PersonaCard[] }) {
  if (patches.length === 0) return null;
  return (
    <section className="chat-aside" aria-label="Suggested report changes">
      <h3>Suggested report changes (not applied)</h3>
      <ul>
        {patches.map((p, i) => (
          <li key={i}>
            <b>{speakerFor(p.persona, cards).name}</b>: {p.reason} <span className="chat-muted">({p.ops} {p.ops === 1 ? "change" : "changes"})</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
