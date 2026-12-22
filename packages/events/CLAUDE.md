# packages/events

- No cloud adapters. Transport is SSE from the Node relay (`services/api/src/relay`); this package holds the client, parser, reorder buffer, sequencer and schema validators (Node-only, subpath `@mye/events/validate`; never export them from the index, the web app imports the index).
- The SSE wire format in README is a contract with the relay and the web app. Change them together.
- Two lanes: run lane (`seq < API_SEQ_BASE`) is reordered, resume = highest delivered run-lane seq, gaps skipped on timeout or at run.done/run.error. API lane (`seq >= API_SEQ_BASE`, 1_000_000) is delivered immediately, deduped, never used for resume. Permanent seq gaps are normal.
- Never put secrets in events or log request bodies.
- Commands: `pnpm --filter @mye/events typecheck | test`.
