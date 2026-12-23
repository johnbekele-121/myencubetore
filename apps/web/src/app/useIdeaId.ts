import { useEffect, useRef } from "react";
import { useParams } from "react-router-dom";

/** The current idea comes from the URL (/ideas/:ideaId/...). Undefined on / and /settings. */
export function useIdeaId(): string | undefined {
  return useParams().ideaId;
}

/** Keeps the last idea the user looked at, so nav stays usable on / and /settings. Persisted in localStorage (an id, not a secret). */
const LAST_IDEA_KEY = "mye.lastIdea";
const IDEA_ID = /^[A-Za-z0-9_-]{1,64}$/;

function readLastIdea(): string | undefined {
  try {
    const v = localStorage.getItem(LAST_IDEA_KEY);
    return v && IDEA_ID.test(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** The idea in the URL, else the last one opened. Kept in localStorage (an id, not a secret) so the
 * stage nav still points at it after a reload on /profile or /settings. */
export function useRememberedIdea(): string | undefined {
  const current = useIdeaId();
  const last = useRef<string | undefined>(undefined);
  if (last.current === undefined) last.current = readLastIdea();
  if (current) last.current = current;
  useEffect(() => {
    if (!current) return;
    try {
      localStorage.setItem(LAST_IDEA_KEY, current);
    } catch {
      // storage unavailable (private mode): fall back to memory only
    }
  }, [current]);
  return current ?? last.current;
}
