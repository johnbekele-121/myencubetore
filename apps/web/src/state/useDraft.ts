// Text drafts that must survive a tab switch or a refresh: sessionStorage, bounded, versioned keys.
// Never use this for secrets (API keys stay in component memory only).
import { useCallback, useState } from "react";

const PREFIX = "mye.v1.draft:";
export const MAX_DRAFT_CHARS = 50_000;

export function readDraft(key: string): string {
  try {
    return sessionStorage.getItem(PREFIX + key) ?? "";
  } catch {
    return "";
  }
}

export function writeDraft(key: string, value: string): void {
  try {
    if (value === "") sessionStorage.removeItem(PREFIX + key);
    else sessionStorage.setItem(PREFIX + key, value.slice(0, MAX_DRAFT_CHARS));
  } catch {
    // storage full or unavailable: the draft just stays in memory
  }
}

/** Remove stored drafts under `prefix` whose remaining key part `keep` rejects. */
export function pruneDrafts(prefix: string, keep: (rest: string) => boolean): void {
  try {
    const full = PREFIX + prefix;
    const drop: string[] = [];
    for (let i = 0; i < sessionStorage.length; i++) {
      const k = sessionStorage.key(i);
      if (k?.startsWith(full) && !keep(k.slice(full.length))) drop.push(k);
    }
    for (const k of drop) sessionStorage.removeItem(k);
  } catch {
    // storage unavailable
  }
}

export const clearDraft = (key: string): void => writeDraft(key, "");

/**
 * `[value, setValue, clear]` backed by sessionStorage under `key` (include the idea id where it applies).
 * Render the owner with `key={ideaId}` or change `key` to switch drafts: the state re-reads when the storage key changes.
 */
export function useDraft(key: string): [string, (v: string) => void, () => void] {
  const [state, setState] = useState(() => ({ key, value: readDraft(key) }));
  const value = state.key === key ? state.value : readDraft(key);
  if (state.key !== key) setState({ key, value });
  const set = useCallback(
    (v: string) => {
      writeDraft(key, v);
      setState({ key, value: v });
    },
    [key],
  );
  const clear = useCallback(() => {
    clearDraft(key);
    setState({ key, value: "" });
  }, [key]);
  return [value, set, clear];
}
