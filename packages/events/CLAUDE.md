# packages/events

- No cloud adapters. Transport is SSE from the Node relay (`services/api/src/relay`); this package holds the client, parser, reorder buffer, sequencer and schema validators.
- The SSE wire format in README is a contract with the relay and the web app. Change them together.
- `ReorderBuffer` resumes from the last contiguously delivered seq, not the highest seen (api-emitted events use a high seq offset).
- Never put secrets in events or log request bodies.
- Commands: `pnpm --filter @mye/events typecheck | test`.
