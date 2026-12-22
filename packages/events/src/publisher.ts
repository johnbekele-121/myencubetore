import type { KnownEventType, RunEvent } from "@mye/contracts";

export type EventBody = { type: KnownEventType } & Record<string, unknown>;
import { runChannel, type HeaderProvider } from "./adapters.js";

export interface Publisher {
  publish(runId: string, events: RunEvent[]): Promise<void>;
}

/** Local dev bus: POST http://localhost:4510/pub {channel, events:[...objects]} */
export function localPublisher(base = "http://localhost:4510"): Publisher {
  return {
    async publish(runId, events) {
      const r = await fetch(`${base}/pub`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ channel: runChannel(runId), events }),
      });
      if (!r.ok) throw new Error(`local bus publish failed: ${r.status}`);
    },
  };
}

/**
 * AppSync Events HTTP publish: POST https://{httpDomain}/event {channel:"/runs/x", events:[json strings]}.
 * `auth` returns request headers: API key, Cognito token, or SigV4 headers for IAM (inject a signer).
 * AppSync accepts at most 5 events per request, so batches are chunked.
 */
export function appSyncPublisher(httpDomain: string, auth: HeaderProvider): Publisher {
  return {
    async publish(runId, events) {
      for (let i = 0; i < events.length; i += 5) {
        const body = JSON.stringify({ channel: `/${runChannel(runId)}`, events: events.slice(i, i + 5).map((e) => JSON.stringify(e)) });
        const r = await fetch(`https://${httpDomain}/event`, {
          method: "POST",
          headers: { "content-type": "application/json", ...(await auth()) },
          body,
        });
        if (!r.ok) throw new Error(`appsync publish failed: ${r.status}`);
      }
    },
  };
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
