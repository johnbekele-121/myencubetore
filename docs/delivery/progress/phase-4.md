# Phase 4 progress: Web app MVP

Orchestrator: Opus. Workers: sonnet (haiku for small mechanical tasks). Delivery: one PR per work package, cut from `main`, merged when every CI gate is green (LOOP §9).

## Baseline (`main` @ 235b47e)

`pnpm check` exit 0: pytest 612 · api 117 (+1 skipped) · events 30 · engine 10 · contracts 9 · chat 2 · cargo 31. `apps/web` does not exist yet.

## Plan

| Round | WP | Branch | Owner |
|---|---|---|---|
| R1 | WP1 scaffold, UI kit, anchors | `p4/web-scaffold` | web-dev |
| R1 | WP4 backend gaps: `GET /v1/runs?ideaId=`, `GET /v1/reports/:id/diff` (contract `ReportDiff`), `GET /v1/personas`, SPA serving | `p4/api-gaps` | ts-service-dev + python-agent-dev |
| R2 | WP2a Workspace · WP2b Agent desk · WP2c Report + Versions + diff (+ WP3 engine preview) · WP2d Settings | `p4/<screen>` | web-dev ×4 |
| R3 | WP5 Playwright E2E · WP6 review | `p4/e2e` | test-engineer, reviewer, security-reviewer |

## Rounds

- [x] Contract: `ReportDiff` (435d6e7)
- [x] R1: backend gaps #13 (`GET /v1/runs?ideaId=`, report diff, persona catalog, SPA serving, CSP), scaffold + UI kit + anchors #14
- [x] R2: workspace #15, agent desk #16, report + versions + engine preview #17, settings #18
- [x] R3: Playwright E2E #21; flaky events test fixed #19

## Reviews

Correctness and security reviews ran on the scaffold and all four screens before their PRs. Fixed: dev-proxy Origin handling (M1), CSP and security headers on the SPA (M2), error-message caps, fatal 4xx in the SSE client and bounded 429 retries, run store fallback to run status, query cache refetch of errors, settings drafts and search-key clearing, desk query invalidation. The E2E worker found that `startPlatform` let stripped provider keys back in from `process.env`; fixed with `baseEnv` (#21).

## Exit gate (fresh on `main` @ cc42e18)

| Command | Result |
|---|---|
| `pnpm check` | exit 0: pytest 618 · api 131 (+1 skipped) · web 80 · events 33 · contracts 18 · engine 10 · ui 4 · chat 2 · cargo 31 |
| `MYE_E2E=1 pnpm --filter @mye/web e2e` | 1 passed (5.4 s): settings → idea → run → desk done → report → sources → versions diff |
| `pnpm --filter @mye/web build && du -sh apps/web/dist` | 1.7 MB on disk. JS 112 KB gzip in total (main chunk 87 KB, screens lazy); target < 400 KB met. WASM (437 KB gzip) is a separate lazy asset, loaded only for the score preview. |

CI: 12 checks on every PR, Playwright runs in the smoke job.

## Deferred

- happy-dom replaces jsdom in unit tests (jsdom 26 pulled a vulnerable parse5; jsdom 27 needs Node ≥ 22.12).
- Visual polish against the prototype is limited to layout and copy; no pixel matching.
