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
- [ ] R1
- [ ] R2
- [ ] R3, exit gate
