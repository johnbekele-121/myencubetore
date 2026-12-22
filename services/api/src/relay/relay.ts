import { validateRunEvent } from "@mye/events";
import type { RunEvent } from "@mye/contracts";
import type { RunRecord, SqliteRepo, StoredEvent } from "../repo-sqlite.js";

export const EVENT_RETENTION_DAYS = 30;
const LOCAL_USER = "local";

export class EventValidationError extends Error {
  constructor(
    readonly index: number,
    readonly detail: string,
  ) {
    super(`event ${index} invalid: ${detail}`);
  }
}

const isTerminal = (e: { type: string }) => e.type === "run.done" || e.type === "run.error";

/**
 * One consumer's view of a run: a bounded queue fed by replay + live fan-out.
 * Overflow drops the subscriber (it reconnects with Last-Event-ID) instead of growing memory.
 */
export class Subscription implements AsyncIterable<StoredEvent> {
  private queue: StoredEvent[] = [];
  private waiter: (() => void) | undefined;
  private room: (() => void) | undefined;
  private ended = false;
  private terminalQueued = false;
  dropped = false;
  /** Live events that arrive while replay is still running. */
  pendingLive: StoredEvent[] | null = [];

  constructor(
    readonly runId: string,
    private readonly maxQueue: number,
    private readonly onEnd: (s: Subscription) => void,
  ) {}

  get size() {
    return this.queue.length;
  }
  get isEnded() {
    return this.ended;
  }

  /** Enqueue for the consumer. Returns false (and drops the subscriber) when the queue is full. */
  push(e: StoredEvent): boolean {
    if (this.ended) return false;
    if (this.queue.length >= this.maxQueue) {
      this.dropped = true;
      this.queue = [];
      this.end();
      return false;
    }
    this.queue.push(e);
    if (isTerminal(e)) this.terminalQueued = true;
    this.waiter?.();
    return true;
  }

  get sawTerminal() {
    return this.terminalQueued;
  }

  end() {
    if (this.ended) return;
    this.ended = true;
    this.pendingLive = null;
    this.onEnd(this);
    this.waiter?.();
    this.room?.();
  }

  /** Resolves when the queue has drained below `below` (replay backpressure) or the subscription ended. */
  async whenBelow(below: number): Promise<void> {
    while (!this.ended && this.queue.length >= below) await new Promise<void>((r) => (this.room = r));
  }

  /**
   * Next event, `null` when finished (ended and drained), `undefined` on timeout.
   * The terminal event (run.done / run.error) is the last one delivered once replay is complete.
   */
  async next(timeoutMs?: number): Promise<StoredEvent | null | undefined> {
    for (;;) {
      const e = this.queue.shift();
      if (e) {
        this.room?.();
        return e;
      }
      if (this.ended) return null;
      let timer: NodeJS.Timeout | undefined;
      const woke = await new Promise<boolean>((resolve) => {
        this.waiter = () => resolve(true);
        if (timeoutMs !== undefined) timer = setTimeout(() => resolve(false), timeoutMs);
      });
      this.waiter = undefined;
      if (timer) clearTimeout(timer);
      if (!woke) return undefined;
    }
  }

  close() {
    this.queue = [];
    this.end();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<StoredEvent> {
    for (;;) {
      const e = await this.next();
      if (!e) return;
      yield e;
    }
  }
}

export interface RelayOptions {
  /** Max queued events per subscriber before it is disconnected. */
  maxQueue?: number;
  now?: () => Date;
}

/**
 * Event relay: validated events are stored in SQLite (the replay log) and fanned out to live subscribers.
 * ingest() stores and fans out in one synchronous step, which is what makes replay-then-live gap-free.
 */
export class EventRelay {
  private readonly subs = new Map<string, Set<Subscription>>();
  private readonly maxQueue: number;
  private readonly now: () => Date;
  private closed = false;

  constructor(
    readonly repo: SqliteRepo,
    opts: RelayOptions = {},
  ) {
    this.maxQueue = opts.maxQueue ?? 1000;
    this.now = opts.now ?? (() => new Date());
  }

  /** Delete events past retention. Call once at startup. */
  purge(): number {
    return this.repo.purgeEventsOlderThan(EVENT_RETENTION_DAYS, this.now());
  }

  get subscriberCount(): number {
    let n = 0;
    for (const s of this.subs.values()) n += s.size;
    return n;
  }

  /** Validates every event first (nothing is stored if one is invalid), then stores and fans out. Returns events newly stored. */
  ingest(events: readonly unknown[]): number {
    const valid: RunEvent[] = [];
    events.forEach((e, i) => {
      const r = validateRunEvent(e);
      if (!r.ok) throw new EventValidationError(i, r.error);
      valid.push(r.value);
    });
    const byRun = new Map<string, RunEvent[]>();
    for (const e of valid) (byRun.get(e.runId) ?? byRun.set(e.runId, []).get(e.runId)!).push(e);
    let stored = 0;
    for (const [runId, evs] of byRun) {
      // Per-event insert so duplicates (same runId+seq) are neither re-stored nor re-delivered.
      const fresh = this.repo.db.transaction(() => evs.filter((e) => this.repo.appendEvents(runId, [e as unknown as StoredEvent]) === 1))();
      stored += fresh.length;
      for (const e of fresh) this.trackRun(e);
      for (const e of fresh) this.fanOut(runId, e as unknown as StoredEvent);
    }
    return stored;
  }

  private trackRun(e: RunEvent) {
    if (e.type !== "run.started" && e.type !== "run.done" && e.type !== "run.error") return;
    const nowIso = this.now().toISOString();
    const cur = this.repo.getRun(e.runId);
    const base: RunRecord = cur ?? { id: e.runId, ideaId: "unknown", userId: LOCAL_USER, state: "queued", status: {}, createdAt: nowIso, updatedAt: nowIso };
    if (e.type === "run.started") {
      if (base.state === "done" || base.state === "error") return;
      this.repo.putRun({ ...base, state: "running", updatedAt: nowIso });
    } else if (e.type === "run.done") {
      const { tokensIn, tokensOut, costUsd, costKnown, failed, rejected } = e;
      this.repo.putRun({ ...base, state: "done", updatedAt: nowIso, status: { ...base.status, endedAt: e.ts, tokensIn, tokensOut, costUsd, ...(costKnown !== undefined ? { costKnown } : {}), ...(failed ? { failed } : {}), ...(rejected ? { rejected } : {}) } });
    } else {
      this.repo.putRun({ ...base, state: "error", updatedAt: nowIso, status: { ...base.status, endedAt: e.ts, error: { code: e.code, message: e.message.slice(0, 500) } } });
    }
  }

  private fanOut(runId: string, e: StoredEvent) {
    const set = this.subs.get(runId);
    if (!set) return;
    for (const s of [...set]) {
      if (s.pendingLive) {
        if (s.pendingLive.length >= this.maxQueue) {
          s.dropped = true;
          s.end();
        } else s.pendingLive.push(e);
      } else {
        s.push(e);
        if (isTerminal(e)) s.end(); // terminal event stays queued; consumer drains then sees the end
      }
    }
  }

  /**
   * Replays stored events after `afterSeq`, then continues live. The live listener is registered first,
   * and events seen during replay are de-duplicated by seq, so there is no gap and no duplicate.
   * Ends after the run's terminal event has been delivered.
   */
  subscribe(runId: string, afterSeq = -1): Subscription {
    const sub = new Subscription(runId, this.maxQueue, (s) => {
      const set = this.subs.get(s.runId);
      set?.delete(s);
      if (set?.size === 0) this.subs.delete(s.runId);
    });
    if (this.closed) {
      sub.end();
      return sub;
    }
    (this.subs.get(runId) ?? this.subs.set(runId, new Set()).get(runId)!).add(sub);
    void this.replay(sub, afterSeq);
    return sub;
  }

  private async replay(sub: Subscription, afterSeq: number) {
    try {
      const sent = new Set<number>();
      let cursor = afterSeq;
      const page = 200;
      for (;;) {
        await sub.whenBelow(Math.max(1, this.maxQueue - page));
        if (sub.isEnded) return;
        const rows = this.repo.eventsSince(sub.runId, cursor, page);
        if (rows.length === 0) break;
        for (const e of rows) {
          if (!sub.push(e)) return;
          sent.add(e.seq);
          cursor = e.seq;
        }
        if (rows.length < page) break;
      }
      // Drain what arrived live meanwhile. Synchronous from here: no new event can interleave.
      const pending = sub.pendingLive ?? [];
      sub.pendingLive = null;
      for (const e of pending) {
        if (e.seq <= afterSeq || sent.has(e.seq)) continue;
        if (!sub.push(e)) return;
      }
      if (sub.sawTerminal) sub.end();
    } catch {
      sub.close();
    }
  }

  /** Disconnect every subscriber (graceful shutdown). */
  close() {
    this.closed = true;
    for (const set of [...this.subs.values()]) for (const s of [...set]) s.end();
  }
}
