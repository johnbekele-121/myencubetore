// One place that decides how an idea is named on screen. `raw` stays the founder's text (sent to agents,
// used as run input); `title` and `summary` are the model's digest and may be missing.
import type { Idea } from "../api/client";

export const TITLE_MIN = 3;
export const TITLE_MAX = 80;
export const SUMMARY_MIN = 10;
export const SUMMARY_MAX = 280;

type Named = Pick<Idea, "raw"> & Partial<Pick<Idea, "title">>;

/** First non-empty line of the raw text, whitespace collapsed, truncated to `max`. Empty text gives "Untitled idea". */
export function shortRaw(raw: string | undefined, max = 40): string {
  const t = (raw ?? "").split("\n").find((l) => l.trim())?.replace(/\s+/g, " ").trim() ?? "";
  if (!t) return "Untitled idea";
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/** Display name of an idea: the digested title when present, else the shortened raw text. Never the id. */
export function ideaTitle(idea: Named | undefined, max = 40): string {
  const title = idea?.title?.replace(/\s+/g, " ").trim();
  if (title) return title.length > max ? `${title.slice(0, max - 1).trimEnd()}…` : title;
  return shortRaw(idea?.raw, max);
}

/** An idea whose brief is not ready and that has no report yet: it still needs the guided intake. Legacy ideas have no `intakeStatus`. */
export const isDraftIdea = (idea: Pick<Idea, "currentVersion" | "intakeStatus">): boolean => idea.currentVersion === 0 && idea.intakeStatus !== "ready";
