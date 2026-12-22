import type { RunEvent } from "@mye/contracts";

/**
 * Delivers events in `seq` order. Duplicates (seq already delivered) are dropped.
 * If a gap persists while `maxBuffered` events pile up, the buffer flushes past the gap
 * so a lost event can never stall the UI.
 */
export class ReorderBuffer {
  private next: number;
  private readonly pending = new Map<number, RunEvent>();

  constructor(
    private readonly maxBuffered = 64,
    startSeq = 0,
  ) {
    this.next = startSeq;
  }

  push(ev: RunEvent): RunEvent[] {
    if (ev.seq < this.next || this.pending.has(ev.seq)) return [];
    this.pending.set(ev.seq, ev);
    const out = this.drain();
    if (this.pending.size > this.maxBuffered) {
      this.next = Math.min(...this.pending.keys());
      out.push(...this.drain());
    }
    return out;
  }

  /** Deliver everything buffered, in order, skipping gaps (call on run end). */
  flush(): RunEvent[] {
    const out = [...this.pending.values()].sort((a, b) => a.seq - b.seq);
    this.pending.clear();
    const last = out.at(-1);
    if (last) this.next = last.seq + 1;
    return out;
  }

  /** Number of events held back behind a gap. */
  get size(): number {
    return this.pending.size;
  }

  /** Skip the gap at the head: jump to the lowest buffered seq and deliver what is contiguous from there. */
  skipGap(): RunEvent[] {
    if (this.pending.size === 0) return [];
    this.next = Math.min(...this.pending.keys());
    return this.drain();
  }

  get expected(): number {
    return this.next;
  }

  private drain(): RunEvent[] {
    const out: RunEvent[] = [];
    let ev = this.pending.get(this.next);
    while (ev) {
      out.push(ev);
      this.pending.delete(this.next);
      this.next += 1;
      ev = this.pending.get(this.next);
    }
    return out;
  }
}
