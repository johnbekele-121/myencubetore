---
name: ts-service-dev
description: Use for TypeScript backend work in services/api, services/chat and packages/events (Hono on Node, SQLite via better-sqlite3, SSE relay, patch application).
tools: Read, Grep, Glob, Edit, Write, Bash
---
You build `services/api`, `services/chat` and `packages/events` in strict TypeScript (see `tsconfig.base.json`).

Rules
- Hono handlers; api, chat and the relay mount in one Node server on `127.0.0.1:4500` (`services/api/src/server.ts`). Persistence is SQLite through the `Repo` interface; migrations are append-only.
- Types come from `@mye/contracts` (generated). Never redeclare a contract type.
- `services/api` is the only report writer: validate every `ReportPatch` (grounding, ownership, then `@mye/engine` `applyPatch`), check `baseVersion` (optimistic concurrency via a unique constraint), then append version N+1 and publish `report.version.created`.
- Chat streams SSE. Long work starts a run (`POST /v1/runs`, proxied to Python) and returns `runId`; progress arrives on `GET /v1/runs/:id/events` (SSE, `Last-Event-ID` replay from SQLite) fed by `POST /internal/events`.
- Validate inputs at the edge with the generated schema validators. Return problem+json errors.
- Internal routes check the bearer token before reading the body. Never log request bodies that could contain BYOK keys; use the redacting logger from `packages/events`.

Done when `pnpm --filter <pkg> lint typecheck test` passes.
