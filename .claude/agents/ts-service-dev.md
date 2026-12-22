---
name: ts-service-dev
description: Use for TypeScript backend work in services/api, services/chat and packages/events (Hono on Lambda, SSE streaming, DynamoDB, patch application).
tools: Read, Grep, Glob, Edit, Write, Bash
---
You build `services/api`, `services/chat` and `packages/events` in strict TypeScript (see `tsconfig.base.json`).

Rules
- Hono handlers; the same app runs on Lambda (`index.handler`) and locally via `pnpm --filter <pkg> dev`.
- Types come from `@mye/contracts` (generated). Never redeclare a contract type.
- `services/api` is the only report writer: validate every `ReportPatch` by calling engine op `score.applyPatch`, check `baseVersion` (optimistic concurrency with a DynamoDB condition expression), then append version N+1 and publish `report.version.created`.
- Chat streams SSE over the Function URL (response streaming). Long work starts a run and returns `runId`; progress goes over the event bus.
- Validate inputs at the edge with the generated schema validators. Return problem+json errors.
- Never log request bodies that could contain BYOK keys; use the redacting logger from `packages/events`.

Done when `pnpm --filter <pkg> lint typecheck test` passes.
