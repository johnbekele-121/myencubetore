import { useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { Button, Card, Field, Input, Textarea, useToast } from "@mye/ui";
import { api, ApiError, type Idea } from "../../api/client";
import { anchorProps } from "../../anchors";
import { ideaTitle, SUMMARY_MAX, SUMMARY_MIN, TITLE_MAX, TITLE_MIN } from "../../lib/idea";
import { IDEAS_KEY } from "../../state/ideas";
import { invalidate } from "../../state/useQuery";
import { BRIEF_FIELDS, FUNDING_LABEL } from "../intake/model";
import { countryName } from "./countries";

/** Toast text for a failed digest call. */
export function digestErrorMessage(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 429) return "Daily token budget reached. Raise it in Settings → Budget and limits.";
    if (e.status === 503) return "No model provider is set up. Add one in Settings.";
  }
  return "Could not tidy up the title. Try again in a moment.";
}

const lenOk = (s: string, min: number, max: number) => s.trim().length >= min && s.trim().length <= max;

/** The selected idea: digested title and summary, the founder's original text, edit and tidy-up actions. */
export function IdeaPanel({ idea }: { idea: Idea }) {
  const [editing, setEditing] = useState(false);
  const [tidying, setTidying] = useState(false);
  const toast = useToast();
  const navigate = useNavigate();
  const briefRows = [
    ...BRIEF_FIELDS.flatMap((f) => (idea.brief?.[f.key] ? [{ key: f.key, label: f.label, value: idea.brief[f.key] as string }] : [])),
    ...(idea.scenario?.market ? [{ key: "market", label: "Market", value: countryName(idea.scenario.market) }] : []),
    ...(idea.scenario?.funding ? [{ key: "funding", label: "Funding", value: FUNDING_LABEL[idea.scenario.funding] }] : []),
  ];
  const hasBrief = briefRows.length > 0;
  const openBrief = () => navigate(`/ideas/${encodeURIComponent(idea.id)}/brief`);

  async function tidy() {
    if (tidying) return;
    setTidying(true);
    try {
      await api.ideas.digest(idea.id);
      invalidate(IDEAS_KEY);
      toast.push({ message: "Title and summary updated.", tone: "good" });
    } catch (e) {
      toast.push({ message: digestErrorMessage(e), tone: "crit" });
    } finally {
      setTidying(false);
    }
  }

  const actions = editing ? undefined : (
    <>
      {idea.title ? null : (
        <Button size="sm" loading={tidying} onClick={() => void tidy()} {...anchorProps("btn", "tidy-idea")}>
          {tidying ? "Tidying…" : "Tidy up title"}
        </Button>
      )}
      <Button size="sm" onClick={openBrief} {...anchorProps("btn", "open-brief", idea.id)}>
        {hasBrief ? "Edit brief" : "Complete the brief"}
      </Button>
      <Button size="sm" onClick={() => setEditing(true)} {...anchorProps("btn", "edit-idea")}>
        Edit
      </Button>
    </>
  );

  return (
    <Card as="section" aria-label="Selected idea" title={ideaTitle(idea, TITLE_MAX)} actions={actions} className="ws-idea">
      {editing ? (
        <EditForm idea={idea} onDone={() => setEditing(false)} />
      ) : (
        <>
          {idea.summary ? <p className="ws-summary">{idea.summary}</p> : null}
          {hasBrief ? (
            <dl className="ws-brief" aria-label="Brief">
              {briefRows.map((r) => (
                <div key={r.key} className="ws-brief-row">
                  <dt>{r.label}</dt>
                  <dd>{r.value === "unknown" ? <span className="ws-dim">Unknown</span> : r.value}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          <details className="ws-original">
            <summary {...anchorProps("btn", "show-original")}>Original text</summary>
            <p className="ws-original-text">{idea.raw}</p>
          </details>
        </>
      )}
    </Card>
  );
}

function EditForm({ idea, onDone }: { idea: Idea; onDone: () => void }) {
  const [title, setTitle] = useState(idea.title ?? "");
  const [summary, setSummary] = useState(idea.summary ?? "");
  const [errors, setErrors] = useState<{ title?: string; summary?: string }>({});
  const [saving, setSaving] = useState(false);
  const toast = useToast();

  async function save(ev: FormEvent) {
    ev.preventDefault();
    if (saving) return;
    const next: { title?: string; summary?: string } = {};
    if (!lenOk(title, TITLE_MIN, TITLE_MAX)) next.title = `Use ${TITLE_MIN} to ${TITLE_MAX} characters for the title.`;
    if (!lenOk(summary, SUMMARY_MIN, SUMMARY_MAX)) next.summary = `Use ${SUMMARY_MIN} to ${SUMMARY_MAX} characters for the summary.`;
    setErrors(next);
    if (next.title || next.summary) return;
    setSaving(true);
    try {
      await api.ideas.update(idea.id, { title: title.trim(), summary: summary.trim() });
      invalidate(IDEAS_KEY);
      toast.push({ message: "Idea updated.", tone: "good" });
      onDone();
    } catch (e) {
      const msg = e instanceof ApiError ? [e.error, ...e.messages].join(": ") : "Could not save the idea.";
      toast.push({ message: msg, tone: "crit" });
      setSaving(false);
    }
  }

  return (
    <form className="ws-form" onSubmit={(e) => void save(e)} noValidate aria-label="Edit idea">
      <Field label="Title" hint={`${TITLE_MIN} to ${TITLE_MAX} characters.`} {...(errors.title ? { error: errors.title } : {})}>
        <Input data-autofocus value={title} maxLength={TITLE_MAX + 40} onChange={(e) => setTitle(e.target.value)} />
      </Field>
      <Field label="Summary" hint={`${SUMMARY_MIN} to ${SUMMARY_MAX} characters.`} {...(errors.summary ? { error: errors.summary } : {})}>
        <Textarea rows={3} value={summary} maxLength={SUMMARY_MAX + 80} onChange={(e) => setSummary(e.target.value)} />
      </Field>
      <div className="ws-edit-actions">
        <Button type="submit" variant="primary" loading={saving} {...anchorProps("btn", "save-idea")}>
          Save
        </Button>
        <Button variant="ghost" disabled={saving} onClick={onDone} {...anchorProps("btn", "cancel-edit-idea")}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
