// Tiny cached fetch hook: module-level cache keyed by string, stale-while-revalidate on invalidate.
// Concurrent refetches of one key join the in-flight request; mounted keys revalidate on focus and `online`;
// failed GETs retry (network and 5xx only).
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { ApiError } from "../api/client";

export interface QuerySnapshot<T> {
  data: T | undefined;
  error: Error | undefined;
  /** First load in flight (no data yet). */
  loading: boolean;
  /** Any fetch in flight, including background revalidation. */
  fetching: boolean;
  /** Epoch ms of the last successful fetch or `setQueryData`; undefined until there is data. */
  updatedAt: number | undefined;
}

export interface QueryOptions {
  /** Ms a result counts as fresh. Mounted keys older than this revalidate on focus; default 30 000. */
  staleTime?: number;
  /** Retries after a network/5xx failure (default 2, backoff 500 ms then 1 s). 0 disables. */
  retry?: number;
}

interface Entry {
  snap: QuerySnapshot<unknown>;
  stale: boolean;
  gen: number;
  subs: Set<() => void>;
  fetcher?: (signal: AbortSignal) => Promise<unknown>;
  ctl?: AbortController;
  touched: number;
  staleTime: number;
  retry: number;
}

export const DEFAULT_STALE_MS = 30_000;
const defaults = { retry: 2, backoffMs: 500 };
/** Process-wide defaults (tests set `retry: 0` so a failing fetcher settles at once). */
export function configureQueries(next: Partial<typeof defaults>): void {
  Object.assign(defaults, next);
}
const MAX_ENTRIES = 100;
const cache = new Map<string, Entry>();
const IDLE: QuerySnapshot<unknown> = { data: undefined, error: undefined, loading: false, fetching: false, updatedAt: undefined };
/** Snapshot of an enabled key that has never fetched: the effect starts the fetch right after the first render. */
const PENDING: QuerySnapshot<unknown> = { data: undefined, error: undefined, loading: true, fetching: true, updatedAt: undefined };

function entry(key: string): Entry {
  let e = cache.get(key);
  if (!e) {
    e = { snap: IDLE, stale: true, gen: 0, subs: new Set(), touched: 0, staleTime: DEFAULT_STALE_MS, retry: defaults.retry };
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

/** Worth retrying: no response (status 0 / fetch TypeError) or a 5xx. Never 4xx, never an abort. */
export function isRetryable(err: unknown): boolean {
  if (err instanceof ApiError) return err.status === 0 || err.status >= 500;
  return err instanceof TypeError;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new DOMException("aborted", "AbortError"));
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new DOMException("aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function withRetry(e: Entry, signal: AbortSignal): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await e.fetcher!(signal);
    } catch (err) {
      if (signal.aborted || attempt >= e.retry || !isRetryable(err)) throw err;
      await sleep(defaults.backoffMs * 2 ** attempt, signal);
    }
  }
}

/**
 * Start a fetch. Without `force`, an in-flight fetch for the key is joined (a poll never aborts its own request);
 * with `force` (invalidate) the in-flight one is superseded because its data may predate the change.
 */
function run(key: string, force = true): void {
  const e = entry(key);
  if (!e.fetcher) return;
  if (!force && e.ctl && !e.ctl.signal.aborted && e.snap.fetching) return;
  e.ctl?.abort();
  const ctl = new AbortController();
  e.ctl = ctl;
  const gen = ++e.gen;
  e.stale = false;
  e.snap = { ...e.snap, error: undefined, loading: e.snap.data === undefined, fetching: true };
  emit(e);
  withRetry(e, ctl.signal).then(
    (data) => {
      if (gen !== e.gen) return;
      e.snap = { data, error: undefined, loading: false, fetching: false, updatedAt: Date.now() };
      emit(e);
    },
    (err: unknown) => {
      if (gen !== e.gen || ctl.signal.aborted) return;
      e.snap = { ...e.snap, error: err instanceof Error ? err : new Error(String(err)), loading: false, fetching: false };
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
  else if (e.snap.fetching) {
    // subscribers still mounted: do not leave them on a spinner with a dead request
    e.snap = { ...e.snap, loading: false, fetching: false };
    e.stale = true;
    emit(e);
  }
}

export function clearQueryCache(): void {
  for (const e of cache.values()) e.ctl?.abort();
  cache.clear();
}

/** Read the cached value without subscribing (undefined when absent). */
export function getQueryData<T>(key: string): T | undefined {
  return cache.get(key)?.snap.data as T | undefined;
}

/**
 * Write a value into the cache (optimistic update or a mutation response). Supersedes any in-flight fetch,
 * which would otherwise overwrite it with older data. Does nothing for a key nobody has used.
 */
export function setQueryData<T>(key: string, value: T | ((prev: T | undefined) => T)): void {
  const e = entry(key);
  const data = typeof value === "function" ? (value as (prev: T | undefined) => T)(e.snap.data as T | undefined) : value;
  e.ctl?.abort();
  e.gen++;
  e.stale = false;
  e.snap = { data, error: undefined, loading: false, fetching: false, updatedAt: Date.now() };
  emit(e);
}

/**
 * Run a mutation, then `after()` (usually one of the helpers in `invalidate.ts`) once it succeeded.
 * Returns the mutation result; errors propagate to the caller untouched.
 */
export async function mutate<R>(fn: () => Promise<R>, after?: (result: R) => void): Promise<R> {
  const result = await fn();
  after?.(result);
  return result;
}

/* ---------- revalidation on focus / reconnect ---------- */

let listening = false;
function revalidateMounted(onlyOld: boolean): void {
  const now = Date.now();
  for (const [k, e] of cache) {
    if (e.subs.size === 0 || !e.fetcher) continue;
    if (onlyOld && e.snap.error === undefined && e.snap.updatedAt !== undefined && now - e.snap.updatedAt < e.staleTime) continue;
    run(k, false);
  }
}
function listen(): void {
  if (listening || typeof window === "undefined") return;
  listening = true;
  window.addEventListener("focus", () => revalidateMounted(true));
  window.addEventListener("online", () => revalidateMounted(false));
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") revalidateMounted(true);
  });
}

export interface UseQueryResult<T> extends QuerySnapshot<T> {
  refetch: () => void;
}

/**
 * `key === null` disables the query. The fetcher receives an AbortSignal; pass it to `api.*` calls.
 * Same key anywhere in the app shares one fetch and one result.
 */
export function useQuery<T>(key: string | null, fetcher: (signal: AbortSignal) => Promise<T>, options: QueryOptions = {}): UseQueryResult<T> {
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const staleTime = options.staleTime;
  const retry = options.retry;

  const subscribe = useCallback(
    (cb: () => void) => {
      if (key === null) return () => {};
      const e = entry(key);
      listen();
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
    e.staleTime = staleTime ?? DEFAULT_STALE_MS;
    e.retry = retry ?? defaults.retry;
    // an explicit staleTime also revalidates on mount; without one a cached value is served until invalidated
    const aged = staleTime !== undefined && (e.snap.updatedAt === undefined || Date.now() - e.snap.updatedAt >= staleTime);
    // an aborted in-flight fetch (last subscriber left) leaves fetching=true; restart it as well
    if (e.stale || aged || e.snap.error || (e.snap.fetching && !e.ctl) || (e.ctl?.signal.aborted && e.snap.fetching)) run(key, false);
  }, [key, staleTime, retry]);

  const refetch = useCallback(() => {
    if (key !== null) {
      const e = entry(key);
      e.fetcher = (signal) => fetcherRef.current(signal);
      run(key, false);
    }
  }, [key]);

  return { ...snap, refetch };
}
