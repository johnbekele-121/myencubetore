import type { KnownEventType, RunEvent } from "@mye/contracts";

export type EventBody = { type: KnownEventType } & Record<string, unknown>;

/** Sends events for one run to wherever the relay lives (in-process in the Node server). */
export interface Publisher {
  publish(runId: string, events: RunEvent[]): Promise<void>;
}

/** Assigns monotonic seq + timestamps for one run. One sequencer per run per producer. */
export class Sequencer {
  private seq: number;
  constructor(
    readonly runId: string,
    start = 0,
  ) {
    this.seq = start;
  }
  /** `e` is the event body without the envelope, e.g. `{ type: "text.delta", agentId, text }`. */
  next(e: EventBody): RunEvent {
    return { ...e, runId: this.runId, seq: this.seq++, ts: new Date().toISOString() } as RunEvent;
  }
}
