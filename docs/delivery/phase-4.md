# Phase 4: Web app MVP

**Goal.** A user opens the browser, configures a provider in Settings, enters an idea, watches the agent desk run live, and reads the versioned report with scores, findings, sources, assumptions, the gate and version diffs. Layout and interaction follow the prototype (`prototype/local/prototype.html`, reference only: never copy its seed data, names or personal details into tracked files).

Loop: [LOOP.md](LOOP.md). Branch: `phase-4-web`. Budget: ~4M tokens.

## Scope

In: `apps/web` (React + Vite + TS), `packages/ui` tokens and primitives, anchors (`data-anchor`), SSE client, engine-wasm previews, Settings, Workspace, Agent desk, Report, Versions, Sources. Vitest + Testing Library; Playwright E2E smoke.
Out: Q&A answering, builder profile, chat modes, later stages (phase 5). Their tabs exist as disabled placeholders so navigation and anchors are stable.

## Screens (from the prototype)

| Screen     | Contents                                                                                                                                                                                                                                                                                                                                  | Anchors                                                                                                          |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Workspace  | idea list, new idea (raw text), scenario chips (market, funding), start run                                                                                                                                                                                                                                                               | `btn:new-idea`, `scn:market:<CC>`, `scn:funding:<f>`                                                             |
| Agent desk | personas grouped by wave with avatar/initials/color, status (queued, running, done, failed), live tool calls, streamed text, run totals (tokens, cost or "cost unknown")                                                                                                                                                                  | `persona:<id>`                                                                                                   |
| Report     | overall score vs gate, dimension cards (label, score, owner), tabs: Summary, Market size, Problem severity, Competition, Customer pull, Feasibility, Regulatory risk, Unit economics, Go-to-market, Founder fit, Persona assessments, Sources, Q&A (placeholder); "Approve → Prototype" enabled only when the engine says the gate passes | `tab:<id>`, `dim:<key>`, `finding:<persona>:<n>`, `kpi:overall`, `verdict:gate`, `source:<n>`, `assumption:<id>` |
| Versions   | version list (author, reason, overall before → after), "Show change" diff (findings added/removed, scores changed)                                                                                                                                                                                                                        | `btn:show-change`                                                                                                |
| Settings   | providers list (add/edit: name, protocol, base URL, key with last4 only, toolMode), test connection result with model list, tier mapping with fallbacks, limits, prices, search backend                                                                                                                                                   | `btn:test-connection`, `btn:save-settings`                                                                       |

## Work packages

### WP1 Scaffold + design system (R1)

| Task               | Owner (model)      | Owns                                                     | Acceptance                                                                                                                                 |
| ------------------ | ------------------ | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 1a App shell       | `web-dev` (sonnet) | `apps/web/**` (shell, router, layout, API + SSE clients) | Vite dev proxy to Node :4500; typed API client from `@mye/contracts`; SSE hook with reorder + reconnect via `Last-Event-ID`                |
| 1b UI kit          | `web-dev` (sonnet) | `packages/ui/**`                                         | tokens (light/dark), Button, Chip, Card, Tabs, Avatar, ScoreBar, Badge, Dialog, Toast; no runtime CSS-in-JS (plain CSS modules / CSS vars) |
| 1c Anchor registry | `web-dev` (sonnet) | `apps/web/src/anchors/**`                                | `useAnchor(id)` sets `data-anchor`; registry validated against `packages/contracts/src/anchors.ts` pattern in a test                       |

### WP2 Screens (R2, parallel, one worker per screen group)

| Task                        | Owner (model)      | Owns                                 |
| --------------------------- | ------------------ | ------------------------------------ |
| 2a Workspace + run start    | `web-dev` (sonnet) | `apps/web/src/features/workspace/**` |
| 2b Agent desk               | `web-dev` (sonnet) | `apps/web/src/features/desk/**`      |
| 2c Report + versions + diff | `web-dev` (sonnet) | `apps/web/src/features/report/**`    |
| 2d Settings                 | `web-dev` (sonnet) | `apps/web/src/features/settings/**`  |

Each: component tests with Testing Library against fixture data (synthetic, generic), loading/empty/error states, keyboard navigable, no layout shift on streaming.

### WP3 Engine previews (R2, `web-dev`, sonnet)

Load `engine-wasm` lazily in the browser; dimension score edits preview the overall instantly via `score.overall`; the API remains the writer.

### WP4 Backend gaps (R2, `ts-service-dev`, sonnet)

Whatever the screens need that the API lacks, found by the orchestrator in Plan: likely `GET /v1/runs?ideaId=`, version diff endpoint (`score.applyPatch` output `changed[]` already exists), serving the built SPA.

### WP5 E2E (R3, `test-engineer`, sonnet)

Playwright: start platform with `MYE_FAKE_LLM=1`, add a fake provider in Settings, create idea, start run, wait for all personas done on the desk, open report, check overall + sources tab, open versions and "Show change". Runs headless in `pnpm check` behind `MYE_E2E=1` (CI on).

### WP6 Review

`reviewer` + `security-reviewer`: XSS in streamed text and finding text (render as text, no `dangerouslySetInnerHTML`), keys never in client state beyond the form field, anchors stable.

## Exit gate

```bash
pnpm check
MYE_E2E=1 pnpm --filter @mye/web e2e
pnpm --filter @mye/web build && du -sh apps/web/dist   # record bundle size; target < 400 KB gzip JS excluding wasm
```

## Phase-specific loop notes

- Before WP2, the orchestrator writes the route map, shared state (run store fed by SSE, report query cache) and fixture factories that all screen workers use.
- Screen workers must not edit `apps/web/src/app/**` or `packages/ui/**`; they request primitives from the WP1b worker via the orchestrator.
- Visual reference: open the prototype in a browser; a scout (haiku) may extract layout structure, tab names and copy. Never copy data constants (`IDEA`, `QA`, `SRC`, profile data) from it.
