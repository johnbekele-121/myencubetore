# Phase 6 progress: Enterprise UI/UX overhaul

Orchestrator: Opus. Workers: sonnet for building, visual review and the design critique; haiku for the rule-based audits. Delivery: one PR per work package, cut from `main`, merged when every CI gate is green (LOOP §9). Every web PR was checked in an isolated running platform (fake LLM, temp databases) at 390, 768 and 1440 px in light and dark before it was opened, and its screenshots were reviewed by the orchestrator.

## Work packages

| WP | What | PR |
|---|---|---|
| WP0 | Audits: design critique, interface guidelines, React state; ranked backlog; design skills | #38 |
| WP1 | Design system: `DESIGN.md`, tokens (type scale, cool neutrals, one accent, `light-dark()`), self-hosted Inter, icons, ~20 primitives | #39 |
| WP3 | Client state: `useQuery` dedupe, staleTime, focus and online revalidation, retry; app-level run watcher and invalidation; drafts in session storage; tabs, compare and chat state in the URL | #40 |
| WP2 | Shell: sidebar with idea switcher and grouped navigation, breadcrumbs, docked chat, mobile drawer, keyboard shortcuts | #41 |
| WP4 | Workspace and Settings | #42 |
| WP6 | Versions, Q&A, Builder profile (paginated facts, zoomable graph with label collision avoidance) | #43 |
| WP7 | Chat panel and stage screens | #44 |
| WP5 | Report and Agent desk | #45 |
| WP8a | Design-system completion: Table selection and stacked phone layout, Checkbox, SegmentedControl, Banner, multi-select Menu; bounded frame height; one relative-time helper; 24 px targets; launch fetch fix | #46 |
| WP8b | Responsive and accessibility gate in the E2E (`responsive.spec.ts`: 14 routes × 3 widths × 2 themes, overflow, errors, h1, names, 24 px targets, axe WCAG 2.1 AA); fake engine coverage shape | #47 |
| WP8c | Re-audit P1 fixes: stat strip, narrow tables, save bar clearance, leave guard, score editor base version, run status polling, chat reducer, a11y P2s | #48 |
| — | Chat replies rendered as markdown with finding chips (user request) | #49 |

## Problems caught before merge

- Screenshot review sent back: overlapping graph labels, tables scrolling sideways on phones (versions, report dimensions), underlined link buttons, raw finance keys, a checkbox alone on its own row in stacked tables, list markers and chip spacing in chat.
- The responsive gate found 54 problems on `main` before WP8a: small tap targets, a label-in-name violation on the Settings fallback buttons, and the launch screen fetching its export before the stage was reached.
- CI caught a race in the chat reducer (the saved and streamed reply briefly both on screen); fixed by settling the turn and replacing the messages in one event, with tests for both orderings.
- Semgrep flagged a non-literal regular expression in the markdown renderer; replaced with a character check.

## Exit gate (fresh on `main` @ 2af8796)

| Command | Result |
|---|---|
| `pnpm check` | exit 0: pytest 1206 · api 251 (+1 skipped) · web 320 · chat 72 · ui 43 · contracts 36 · events 36 · engine 10 · cargo 40 |
| `pnpm smoke`, `pnpm smoke:settings` | pass |
| `MYE_E2E=1 pnpm --filter @mye/web e2e` | 2 passed (44 s): `mvp-flow.spec.ts` (full MVP flow) and `responsive.spec.ts` (every route at 390, 768 and 1440 in light and dark: no overflow, no errors, one h1, named controls, 24 px targets, no serious or critical axe violations) |
| Audits re-run | no P0 or P1 open after #48; see `docs/ui/audit/README.md` |
| Every screen verified in the running app | isolated-platform screenshots reviewed per PR; final set reviewed by the design re-check |

## Deferred (P2)

- Leave guard covers link clicks, reload and close, but not the browser Back button or the idea switcher, because the app uses `BrowserRouter`. Moving to a data router would allow `useBlocker`.
- Report hierarchy: the score and verdict are no larger than the counters; score bars below the gate are all red; "Unchanged" repeats on every row.
- Touch controls are 32 px with 44 px only on some phone controls; persona avatar hues carry no meaning; the theme control is text-only.
- Chat: the session picker shows a raw timestamp; the transcript re-renders on every streamed delta.
- State: one SSE stream per run from both the desk and the watcher; profile documents poll without a cap; one runs request per workspace row; stage saves have no base-version check on the server.
- 39 interface-guideline P2s and 11 original plus 8 new React-state P2s remain, listed in `docs/ui/audit/recheck/`.
