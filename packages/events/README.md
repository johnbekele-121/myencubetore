# @mye/events

Run-event bus client. Workers publish `RunEvent`s to channel `runs/{runId}`; the web app and chat subscribe.

```ts
import { appSyncAdapter, localAdapter, subscribe } from "@mye/events";
const off = subscribe(localAdapter(), runId, (e) => { /* known events, in seq order */ });
```

Guarantees: envelope-checked, delivered in `seq` order, duplicates dropped. A persistent gap is skipped after 64 buffered events or at `run.done` / `run.error`. Unknown event types go to `onUnknown`, never to `onEvent`.

## Adapters

| Adapter | Transport |
|---|---|
| `appSyncAdapter({httpDomain, realtimeDomain, auth})` | AppSync Events WebSocket, namespace `runs`, channel `/runs/{runId}` |
| `localAdapter(url = "ws://localhost:4510")` | Local dev bus served by `tools/dev` |

Publishers: `appSyncPublisher(httpDomain, auth)` (HTTP, chunks of 5) and `localPublisher()`. `Sequencer` stamps `seq` and `ts`.

## Local bus protocol (port 4510)

The protocol is implemented by `tools/dev`; this package is the client.

| Direction | Message |
|---|---|
| WS client → server | `{"op":"sub","channel":"runs/<runId>"}` |
| WS client → server | `{"op":"unsub","channel":"runs/<runId>"}` |
| WS server → client | `{"op":"event","channel":"runs/<runId>","event":{...RunEvent}}` |
| HTTP `POST /pub` | body `{"channel":"runs/<runId>","events":[{...RunEvent}]}` → `204`. The server fans out to subscribers and keeps the last 500 events per channel; a new subscriber receives the backlog first. |
