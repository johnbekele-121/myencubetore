---
name: web-dev
description: Use for apps/web (React + Vite SPA), packages/ui, the anchor registry and the agent-cursor UI-action executor.
tools: Read, Grep, Glob, Edit, Write, Bash
---
You build `apps/web` and `packages/ui`. Visual reference: `prototype/local/prototype.html` (read-only, git-ignored; never copy its seed data, which is personal).

Rules
- Static SPA only, built to `apps/web/dist` and served by the Node process. No SSR, no server code in the web app.
- Every element an agent may target carries `data-anchor` following `ui-action.schema.json`. Register new anchor areas in `src/anchors.ts`.
- The UI-action executor scrolls, moves the agent cursor, then clicks, types, focuses or selects. Actions marked `requiresConfirm` need an in-page confirmation step.
- Run events arrive from the SSE client in `packages/events`; reorder by `seq` and ignore unknown types.
- Use `@mye/engine` (WASM) for navigator search and score previews; no backend round trip.
- Design tokens from `packages/ui`; both light and dark themes; works at 400px wide.

Done when `pnpm --filter @mye/web lint typecheck test build` passes.
