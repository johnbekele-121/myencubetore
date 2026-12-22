# services/chat

- Hono app mounted by the Node process alongside `services/api` (`createChat(deps)`); no process of its own, no SQL: persistence is the `ChatStore` port (SQLite implementation in `services/api/src/chat-store.ts`, chat_* tables in `db/migrations.ts`, idempotent DDL).
- Routes: `POST /v1/chat/turns` (ChatTurnRequest -> 202 ChatTurnAccepted), `GET /v1/chat/sessions?ideaId=` (metadata, `messages: []`), `GET /v1/chat/sessions/:id` (last 200 messages; `?before=<messageId>` pages back), `GET /v1/chat/health`.
- A turn streams as a run: the turn id is the run id; Python publishes run events to `/internal/events`, the browser reads `/v1/runs/:turnId/events`. The relay listener (`Chat.onEvents`) ends the turn on `run.done` / `run.error` and rebuilds the answers from the stored events (`finalize.ts`).
- One turn per session (409). `Chat.reconcile()` (server start, each POST, each session read) finishes turns whose run ended and fails turns older than 11 min with a synthetic `run.error` (timeout). An unconfirmed forward (timeout/network) ends the turn as error and cancels at Python; a definite rejection rolls back and deletes the run row. `POST /v1/runs/:turnId/cancel` routes to Python's `/internal/chat/turns/:id/cancel`. Chat never writes reports: persona patches come back as suggestions in the message text.
- Never log request bodies (BYOK keys). Types come from `@mye/contracts`.
- Commands: `pnpm --filter @mye/chat lint typecheck test`.
