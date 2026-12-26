# apps/web

Static SPA (React 19 + Vite + TS strict + react-router). Built to `apps/web/dist`, served by the Node process (`MYE_WEB_DIST`, default `apps/web/dist`). No SSR, no server code, no analytics, no external network calls.

## Layout

- `src/app/**`: shell, routes, nav, theme. Owned by the shell worker. Feature workers do not edit it.
- `src/features/<workspace|intake|desk|report|versions|settings>/index.tsx`: ONE default export per feature (lazy-loaded). A feature worker edits only its own folder.
- `src/api/client.ts`: typed fetch client (`api`, `createApi({fetch})`, `ApiError`). Never log request bodies (settings calls carry keys).
- `src/state/runStore.ts`: `useRun(runId)` + pure `runReducer`. SSE comes from `@mye/events` `subscribeRun` (reorder by seq, Last-Event-ID reconnect); do not write another SSE parser.
- `src/state/useQuery.ts`: cached fetch hook (`useQuery(key, fetcher)`, `invalidate`, `invalidatePrefix`).
- `src/anchors/**`: `useAnchor(area, id, sub?)` / `anchorProps(...)`; areas registered in `registry.ts`. Never hand-type `data-anchor` strings.
- `src/test/{fixtures,mockFetch}.ts`: synthetic fixtures and a routed fake fetch. Fake, generic content only.
- UI primitives and tokens come from `@mye/ui` (`tokens.css`, `components.css`). Every color through tokens; both themes; must work at 400px.

## Rules

- Render all model/user text as text. Never `dangerouslySetInnerHTML`.
- No arithmetic on scores in the client: scores, gate verdicts, diffs come from the API/engine (`@mye/engine` WASM for previews). `toFixed` formatting is fine.
- No secrets in client state beyond the settings form field; API returns `hasKey` + `keyLast4` only.
- Every element an agent may target carries `data-anchor` (grammar in `packages/contracts/schemas/ui-action.schema.json`). New areas: register in `src/anchors/registry.ts`.
- Bound memory: streamed text ~8 KB per persona, 50 tool calls (already in the run store).
- Tests: Vitest + Testing Library + user-event (jsdom 26: Node here is 22.11). Loading, empty and error states per screen.

## Commands

```bash
pnpm --filter @mye/web dev        # Vite on 127.0.0.1:5173, proxies /v1 to 127.0.0.1:4500 (or `pnpm dev` at the root)
pnpm --filter @mye/web lint typecheck test build
```
