# @mye/events

Run-event helpers shared by the Node server and the browser. Events are `RunEvent`s (see `@mye/contracts`); the relay in `services/api` stores them in SQLite and streams them over SSE.

```ts
import { subscribeRun } from "@mye/events";
const ac = new AbortController();
await subscribeRun("http://127.0.0.1:4500", runId, {
  afterSeq: -1,
  onEvent: (e) => { /* known events, in seq order, no duplicates */ },
  signal: ac.signal,
});
```

`subscribeRun` uses `fetch` plus a small SSE parser (Node >= 22 and browsers). It reconnects with `Last-Event-ID` set to the last contiguously delivered seq, and resolves after `run.done` / `run.error` has been delivered. A persistent gap is skipped after 64 buffered events or at the end of the run (`ReorderBuffer`). Unknown event types go to `onUnknown`, never to `onEvent`.

## Exports

| Export | Purpose |
|---|---|
| `subscribeRun(baseUrl, runId, opts)` | SSE client with reconnect and seq reordering |
| `SseParser` | incremental SSE parser |
| `ReorderBuffer` | in-order delivery, duplicate drop, gap skipping |
| `Sequencer`, `Publisher` | stamp `seq` / `ts`; the interface the api uses to emit its own events (in-process relay) |
| `validateRunEvent`, `validateRunStart`, `validateEventBatchShape` | Ajv validators for the generated schemas, compiled once |

## SSE protocol (served by `services/api`)

`GET /v1/runs/:runId/events`, optional `Last-Event-ID` header or `?after=<seq>`.

```
id: <seq>
event: <type>
data: <RunEvent json>
```

A `: hb` comment is sent every 15 s. The stream closes after `run.done` or `run.error`. A client too slow to keep up is disconnected and should reconnect with `Last-Event-ID`.
