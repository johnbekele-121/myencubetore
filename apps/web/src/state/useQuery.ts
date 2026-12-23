// Tiny cached fetch hook: module-level cache keyed by string, stale-while-revalidate on invalidate.
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";

export interface QuerySnapshot<T> {
  data: T | undefined;
  error: Error | undefined;
  /** First load in flight (no data yet). */
  loading: boolean;
  /** Any fetch in flight, including background revalidation. */
  fetching: boolean;
}

interface Entry {
  snap: QuerySnapshot<unknown>;
  stale: boolean;
  gen: number;
  subs: Set<() => void>;
  fetcher?: (signal: AbortSignal) => Promise<unknown>;
  ctl?: AbortController;
  touched: number;
}

const MAX_ENTRIES = 100;
const cache = new Map<string, Entry>();
const IDLE: QuerySnapshot<unknown> = { data: undefined, error: undefined, loading: false, fetching: false };
/** Snapshot of an enabled key that has never fetched: the effect starts the fetch right after the first render. */
const PENDING: QuerySnapshot<unknown> = { data: undefined, error: undefined, loading: true, fetching: true };

function entry(key: string): Entry {
  let e = cache.get(key);
  if (!e) {
    e = { snap: IDLE, stale: true, gen: 0, subs: new Set(), touched: 0 };
    cache.set(key, e);
    if (cache.size > MAX_ENTRIES) {
      for (const [k, v] of cache) {
        if (cache.size <= MAX_ENTRIES) break;
        if (k !== key && v.subs.size === 0) cache.delete(k);
      }
    }
  }
  e.touched = Date.now();
  return e;
}

const emit = (e: Entry) => e.subs.forEach((f) => f());

function run(key: string): void {
  const e = entry(key);
  if (!e.fetcher) return;
  e.ctl?.abort();
  const ctl = new AbortController();
  e.ctl = ctl;
  const gen = ++e.gen;
  e.stale = false;
  e.snap = { data: e.snap.data, error: undefined, loading: e.snap.data === undefined, fetching: true };
  emit(e);
  e.fetcher(ctl.signal).then(
    (data) => {
      if (gen !== e.gen) return;
      e.snap = { data, error: undefined, loading: false, fetching: false };
      emit(e);
    },
    (err: unknown) => {
      if (gen !== e.gen || ctl.signal.aborted) return;
      e.snap = { data: e.snap.data, error: err instanceof Error ? err : new Error(String(err)), loading: false, fetching: false };
      emit(e);
    },
  );
}

/** Mark one key stale; mounted users refetch in the background, keeping old data meanwhile. */
export function invalidate(key: string): void {
  const e = cache.get(key);
  if (!e) return;
  e.stale = true;
  if (e.subs.size > 0) run(key);
}

/** Invalidate every key starting with `prefix`, e.g. `invalidatePrefix("report:idea-1:")`. */
export function invalidatePrefix(prefix: string): void {
  for (const k of [...cache.keys()]) if (k.startsWith(prefix)) invalidate(k);
}

/** Remove one key from the cache (e.g. after the underlying item is deleted). */
export function dropQuery(key: string): void {
  const e = cache.get(key);
  if (!e) return;
  e.ctl?.abort();
  if (e.subs.size === 0) cache.delete(key);
}

export function clearQueryCache(): void {
  for (const e of cache.values()) e.ctl?.abort();
  cache.clear();
}

export interface UseQueryResult<T> extends QuerySnapshot<T> {
  refetch: () => void;
}

/**
 * `key === null` disables the query. The fetcher receives an AbortSignal; pass it to `api.*` calls.
 * Same key anywhere in the app shares one fetch and one result.
 */
export function useQuery<T>(key: string | null, fetcher: (signal: AbortSignal) => Promise<T>): UseQueryResult<T> {
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  const subscribe = useCallback(
    (cb: () => void) => {
      if (key === null) return () => {};
      const e = entry(key);
      e.subs.add(cb);
      return () => {
        e.subs.delete(cb);
        if (e.subs.size === 0) e.ctl?.abort();
      };
    },
    [key],
  );
  const getSnapshot = useCallback(() => {
    if (key === null) return IDLE;
    const e = entry(key);
    // never fetched (or invalidated before any data) and no error: a fetch is about to start
    if (e.snap === IDLE && e.stale) return PENDING;
    return e.snap;
  }, [key]);
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot) as QuerySnapshot<T>;

  useEffect(() => {
    if (key === null) return;
    const e = entry(key);
    e.fetcher = (signal) => fetcherRef.current(signal);
    // an aborted in-flight fetch (last subscriber left) leaves fetching=true; restart it as well
    if (e.stale || e.snap.error || (e.snap.fetching && !e.ctl) || (e.ctl?.signal.aborted && e.snap.fetching)) run(key);
  }, [key]);

  const refetch = useCallback(() => {
    if (key !== null) {
      const e = entry(key);
      e.fetcher = (signal) => fetcherRef.current(signal);
      run(key);
    }
  }, [key]);

  return { ...snap, refetch };
}
