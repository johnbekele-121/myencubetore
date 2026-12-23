# UI audit backlog (Phase 6 WP0)

Three read-only audits of the web app, run on 2026-12-23 before the redesign. Later work packages pick items from the ranked backlog below and tick them off here.

| Report                                             | Skill                            | Scope                                                | Findings                                                   |
| -------------------------------------------------- | -------------------------------- | ---------------------------------------------------- | ---------------------------------------------------------- |
| [design-critique.md](design-critique.md)           | `impeccable` (Operate mode)      | Every screen at 390, 768 and 1440 px, light and dark | Per-screen P0–P2, target IA, design-system gaps, direction |
| [interface-guidelines.md](interface-guidelines.md) | `web-design-guidelines` (Vercel) | `apps/web/src`, `packages/ui/src`                    | 0 P0, 10 P1, 57 P2                                         |
| [react-state.md](react-state.md)                   | `vercel-react-best-practices`    | State, effects, data fetching                        | 2 P0, 9 P1, 16 P2                                          |

## Ranked backlog

| #   | Problem                                                                                                                                                    | Source                  | WP            |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- | ------------- |
| 1   | Horizontal overflow: Report at every width (13-tab strip, fixed grid), Workspace at 768, Profile at 390; only one breakpoint                               | design                  | WP1, WP2, WP5 |
| 2   | Leaving the Agent desk mid-run leaves Report, Versions, Workspace and stages stale                                                                         | state P0                | WP3           |
| 3   | Approve does not refresh stage screens                                                                                                                     | state P0                | WP3           |
| 4   | No type scale; declared fonts never load; ~8 ad hoc sizes                                                                                                  | design                  | WP1           |
| 5   | Navigation mixes global and per-idea items; no idea switcher, breadcrumbs or page headers; chat overlays content                                           | design                  | WP2           |
| 6   | Card stacks instead of tables; equal-weight score and gate cards; repeated "Edit score" and answer boxes                                                   | design                  | WP5, WP6      |
| 7   | Profile is one very long page: unpaginated facts, import form first, unreadable graph                                                                      | design                  | WP6           |
| 8   | Polling aborts its own in-flight request; no revalidate on focus, no retry, no staleTime                                                                   | state P1                | WP3           |
| 9   | Drafts lost on tab switch or navigation: import text, Q&A answers, chat, settings, stage editors                                                           | state P1, guidelines P1 | WP3           |
| 10  | Destructive actions without confirm or undo: delete document, remove fact, regenerate stage                                                                | guidelines P1           | WP6, WP7      |
| 11  | Per-idea local state not keyed by idea; stage editors can overwrite a newer artefact                                                                       | state P1                | WP3           |
| 12  | Missing primitives: Table, Input, Select, Menu, Tooltip, Drawer, PageHeader, Breadcrumbs, Skeleton, icons; Pill/Badge/Chip overlap; duplicated dark tokens | design                  | WP1           |
| 13  | Tap targets under 32 px (119 on Profile); theme button's accessible name misses its label                                                                  | design, guidelines      | WP1, WP8      |
| 14  | Leaked raw values: unrounded scores, raw idea ids, uppercase mono pills for every label                                                                    | design                  | WP4–WP7       |
| 15  | Mobile chat dock uses a hard-coded top offset                                                                                                              | guidelines P1           | WP2           |

The remaining P2 items stay in the three reports; WP8 re-runs all three audits and closes what is left.

## Direction (input to WP1)

From the critique: a quiet, dense operator tool. One type family with a fixed scale, cool neutral ramp with one desaturated accent, status colours reserved for verdicts and grounding, small radius, borders over shadows, compact 32 px controls (44 px touch targets on small screens), tables for data, one icon set, motion only for state changes. Target IA: a sidebar with an idea switcher and per-idea pages, a slim top bar with breadcrumbs and run status, a page header on every screen, chat as a docked side panel on desktop and a sheet on phones.

## Re-check after the overhaul (WP8)

The three audits were re-run on `main` after WP4–WP8b ([recheck/](recheck/)), and every remaining P1 was then fixed in WP8c (#48).

| Report | Original | Open at re-check | After WP8c (#48) |
|---|---|---|---|
| [recheck/design-critique.md](recheck/design-critique.md) | 36 findings | 22 closed, 12 partly closed, 2 not verifiable; new: 0 P0, 4 P1, 14 P2 | 4 new P1 closed (stat strip gap, workspace and provider tables on narrow screens, save bar overlap) |
| [recheck/interface-guidelines.md](recheck/interface-guidelines.md) | 0 P0, 10 P1, 57 P2 | 2 P1 (no leave guard in stage editors), 39 P2; new: 3 P2 | P1 closed; focus-ring, live-region, toast and label-in-name P2s closed |
| [recheck/react-state.md](recheck/react-state.md) | 2 P0, 9 P1, 16 P2 | 0 P0, 1 P1 (chat effect machine), 11 P2; new: 2 P1, 8 P2 | P1s closed (chat lifecycle in a reducer, score editor keeps its base version, run watcher polls instead of giving up) |

Items 1–15 in the ranked backlog above are closed. The remaining P2 items are listed in [docs/delivery/progress/phase-6.md](../../delivery/progress/phase-6.md) under "Deferred".
