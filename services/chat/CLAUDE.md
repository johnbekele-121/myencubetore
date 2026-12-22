# services/chat

- Hono app mounted by the Node process alongside `services/api` (`createChatApp()`); no process of its own.
- Phase 2: placeholder `GET /v1/chat/health`. Chat turns (SSE) and the mode router arrive in phase 5.
- Never log request bodies (BYOK keys). Types come from `@mye/contracts`.
- Commands: `pnpm --filter @mye/chat typecheck | test`.
