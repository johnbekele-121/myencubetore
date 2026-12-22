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

`subscribeRun` uses `fetch` plus a small SSE parser (Node >= 22 and browsers). Two lanes:

- Run lane (`seq < API_SEQ_BASE`): reordered by `ReorderBuffer`, duplicates dropped. A gap at the head is skipped after `gapTimeoutMs` (default 2000 ms), after `maxBuffered` events, or when `run.done` / `run.error` arrives (the buffer is flushed in seq order, gaps skipped, terminal last). Permanent gaps are normal (the Python publisher may drop `text.delta` after assigning a seq).
- API lane (`seq >= API_SEQ_BASE = 1_000_000`, e.g. `report.version.created` from the api): delivered immediately in arrival order, deduped by seq, never counted for contiguity or used for resume.

It reconnects with `Last-Event-ID` set to the highest delivered run-lane seq and resolves after `run.done` / `run.error` has been delivered. A received chunk is always processed in full, so API-lane events that follow the terminal event in a replay are delivered. Unknown event types go to `onUnknown`, never to `onEvent`.

## Exports

| Export | Purpose |
|---|---|
| `subscribeRun(baseUrl, runId, opts)` | SSE client with reconnect and seq reordering |
| `SseParser` | incremental SSE parser |
| `ReorderBuffer` | in-order delivery, duplicate drop, gap skipping |
| `API_SEQ_BASE` | seq offset of api-emitted events (separate lane) |
| `Sequencer`, `Publisher` | stamp `seq` / `ts`; the interface the api uses to emit its own events (in-process relay) |

## Validators (Node only)

`import { validateRunEvent, validateRunStart, validateEventBatchShape } from "@mye/events/validate"`. Ajv validators for the generated schemas, compiled once. They are a separate subpath so browser bundles importing `@mye/events` do not pull in ajv and every schema.

## SSE protocol (served by `services/api`)

`GET /v1/runs/:runId/events`, optional `Last-Event-ID` header or `?after=<seq>`.

```
id: <seq>
event: <type>
data: <RunEvent json>
```

A `: hb` comment is sent every 15 s. The stream closes after `run.done` or `run.error`. A client too slow to keep up is disconnected and should reconnect with `Last-Event-ID`.
