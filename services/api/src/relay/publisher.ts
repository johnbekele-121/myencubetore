import type { Publisher } from "@mye/events";
import type { EventRelay } from "./relay.js";

/** In-process Publisher for events the api itself emits (e.g. report.version.created). */
export function relayPublisher(relay: EventRelay): Publisher {
  return {
    async publish(_runId, events) {
      relay.ingest(events);
    },
  };
}
