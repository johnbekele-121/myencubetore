import { isEnvelope, isKnownEvent, type RunEvent } from "@mye/contracts";
import { runChannel, type BusAdapter } from "./adapters.js";
import { ReorderBuffer } from "./reorder.js";

export interface SubscribeOptions {
  /** Called for envelope-valid events of a type this build doesn't know. Default: ignored. */
  onUnknown?: (e: { type: string; seq: number }) => void;
  maxBuffered?: number;
}

/** Subscribe to a run: envelope check → reorder by seq → known types to `onEvent`. Returns unsubscribe. */
export function subscribe(adapter: BusAdapter, runId: string, onEvent: (e: RunEvent) => void, opts: SubscribeOptions = {}) {
  const buf = new ReorderBuffer(opts.maxBuffered);
  const deliver = (e: RunEvent) => {
    if (isKnownEvent(e)) onEvent(e);
    else opts.onUnknown?.(e);
  };
  const off = adapter.subscribe(runChannel(runId), (msg) => {
    if (!isEnvelope(msg) || msg.runId !== runId) return;
    for (const e of buf.push(msg as RunEvent)) {
      deliver(e);
      if (e.type === "run.done" || e.type === "run.error") buf.flush().forEach(deliver);
    }
  });
  return off;
}
