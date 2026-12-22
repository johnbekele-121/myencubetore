# services/chat

- Hono app mounted by the Node process alongside `services/api` (`createChat(deps)`); no process of its own, no SQL: persistence is the `ChatStore` port (SQLite implementation in `services/api/src/chat-store.ts`, tables from migration 2).
- Routes: `POST /v1/chat/turns` (ChatTurnRequest -> 202 ChatTurnAccepted), `GET /v1/chat/sessions?ideaId=` (metadata, `messages: []`), `GET /v1/chat/sessions/:id`, `GET /v1/chat/health`.
- A turn streams as a run: the turn id is the run id; Python publishes run events to `/internal/events`, the browser reads `/v1/runs/:turnId/events`. The relay listener (`Chat.onEvents`) ends the turn on `run.done` / `run.error` and rebuilds the answers from the stored events (`finalize.ts`).
- One turn per session (409); a turn older than 15 min counts as dead. Chat never writes reports: persona patches come back as suggestions in the message text.
- Never log request bodies (BYOK keys). Types come from `@mye/contracts`.
- Commands: `pnpm --filter @mye/chat lint typecheck test`.
