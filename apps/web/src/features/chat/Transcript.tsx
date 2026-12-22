import { Avatar, Badge } from "@mye/ui";
import type { ChatMessage } from "@mye/contracts";
import type { PersonaCard } from "../../api/client";
import type { PersonaRun, ProposedPatch } from "../../state/runStore";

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

function SpeakerHead({ s, right }: { s: Speaker; right?: React.ReactNode }) {
  return (
    <div className="chat-who">
      <Avatar initials={s.initials} color={s.color} size="sm" />
      <b>{s.name}</b>
      {right}
    </div>
  );
}

/** A saved message. All content is plain text. */
export function SavedMessage({ m, cards }: { m: ChatMessage; cards: PersonaCard[] }) {
  const user = m.role === "user";
  const who: Speaker = user ? { name: "You", initials: "YO" } : speakerFor(m.role === "persona" ? (m.personaId ?? "persona") : m.role, cards);
  return (
    <li className="chat-msg" data-role={m.role}>
      <SpeakerHead s={who} right={m.actions?.length ? <Badge>{m.actions.length} steps</Badge> : null} />
      <p className="chat-text">{m.content}</p>
    </li>
  );
}

export function UserBubble({ text }: { text: string }) {
  return (
    <li className="chat-msg" data-role="user">
      <SpeakerHead s={{ name: "You", initials: "YO" }} />
      <p className="chat-text">{text}</p>
    </li>
  );
}

const TONE = { queued: "neutral", running: "accent", done: "good", failed: "crit" } as const;

/** A streaming agent: live text and its tool calls collapsed. */
export function LiveAgent({ p, cards }: { p: PersonaRun; cards: PersonaCard[] }) {
  const s = speakerFor(p.id, cards);
  const tools = [...new Set(p.tools.map((t) => t.tool))];
  return (
    <li className="chat-msg" data-role="live" data-agent={p.id}>
      <SpeakerHead
        s={s}
        right={
          <Badge tone={TONE[p.status]} live={p.status === "running"}>
            {p.status}
          </Badge>
        }
      />
      {tools.length > 0 ? (
        <details className="chat-tools">
          <summary>
            used {tools[0]}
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
      {p.textTruncated ? <p className="chat-muted">earlier output trimmed</p> : null}
      {p.text ? <p className="chat-text">{p.text}</p> : <p className="chat-muted">{p.status === "running" ? "Thinking…" : "No output."}</p>}
      {p.error ? <p className="chat-error">{p.error}</p> : null}
    </li>
  );
}

/** Read-only: chat never writes the report. */
export function Suggestions({ patches, cards }: { patches: ProposedPatch[]; cards: PersonaCard[] }) {
  if (patches.length === 0) return null;
  return (
    <section className="chat-suggest" aria-label="Suggested report changes">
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
