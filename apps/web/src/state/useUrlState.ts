// URL-backed UI state (search params) so a refresh and back/forward restore the view.
import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";

export type UrlPatch = Record<string, string | undefined>;

type SetParams = ReturnType<typeof useSearchParams>[1];
let pending: { patch: UrlPatch; replace: boolean } | null = null;

/**
 * Update several search params in one navigation. Patches made in the same tick (even from different components)
 * are merged, because `setSearchParams` starts from the params of the render it was created in and a second call
 * would otherwise drop the first. `undefined` or "" removes a param. Other params are preserved.
 * `replace: true` keeps the change out of the history stack (a merged batch replaces only if every part asked to).
 */
function queuePatch(setParams: SetParams, patch: UrlPatch, replace: boolean): void {
  if (pending) {
    Object.assign(pending.patch, patch);
    pending.replace = pending.replace && replace;
    return;
  }
  pending = { patch: { ...patch }, replace };
  queueMicrotask(() => {
    const batch = pending;
    pending = null;
    if (!batch) return;
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const [k, v] of Object.entries(batch.patch)) {
          if (v === undefined || v === "") next.delete(k);
          else next.set(k, v);
        }
        return next;
      },
      { replace: batch.replace },
    );
  });
}

export function useSetUrlParams(): (patch: UrlPatch, opts?: { replace?: boolean }) => void {
  const [, setParams] = useSearchParams();
  return useCallback((patch, opts = {}) => queuePatch(setParams, patch, opts.replace ?? false), [setParams]);
}

/**
 * One search param as state. The default value is never written to the URL (clean links).
 * `replace: true` keeps the change out of the history stack (use for transient picks); default pushes an entry.
 */
export function useUrlParam(name: string, fallback = "", opts: { replace?: boolean } = {}): [string, (v: string | undefined) => void] {
  const [params] = useSearchParams();
  const setMany = useSetUrlParams();
  const fromUrl = params.get(name) ?? fallback;
  // the URL write is batched (microtask), so the new value shows at once and the URL catches up
  const [local, setLocal] = useState<string | undefined>(undefined);
  useEffect(() => setLocal(undefined), [fromUrl]);
  const value = local ?? fromUrl;
  const replace = opts.replace ?? false;
  const set = useCallback(
    (v: string | undefined) => {
      setLocal(v ?? fallback);
      setMany({ [name]: v === fallback ? undefined : v }, { replace });
    },
    [setMany, name, fallback, replace],
  );
  return [value, set];
}
