# Phase 6: Enterprise UI/UX overhaul

**Goal.** Make the web app look and work like a professional operator tool: clear navigation, a consistent design system, predictable state, and layouts that hold at 390, 768 and 1440 px in both themes. The product behaviour, contracts and anchors stay; the look, the information architecture and the client state layer change.

Loop: [LOOP.md](LOOP.md). Branches: `p6/<wp-slug>`, one PR per WP, squash-merged when every CI check is green. Workers: `sonnet` for building and visual judgement, `haiku` for scouts, mechanical edits and rule-based reviews. Skills (in `.agents/skills/`): `impeccable` (critique, audit, shape, polish, adapt, harden), `web-design-guidelines` (Vercel rules), `vercel-react-best-practices` (state, effects, data fetching).

## Scope

In: `packages/ui` (tokens, primitives), `apps/web` (shell, navigation, every screen, client state), E2E and visual checks.
Out: backend behaviour, contracts (unless a screen needs a field that already exists elsewhere), new product features.

## Constraints

- Operate mode: scanability, density and consistency beat decoration. No gradients, no emoji, no novelty fonts. Every colour through tokens; light and dark.
- No new heavy dependencies: no CSS framework migration, no component library. Small, audited additions only (an icon set, if needed).
- Anchors (`data-anchor`) keep their shapes; the navigator registry and `chat.py` stay in step.
- Each WP is verified in the running app (isolated data, headless browser, 390/768/1440, both themes) before its PR.

## Work packages

### WP0 Audit (R1, read-only, parallel)

- Design and UX critique with `impeccable` (sonnet): every screen at three sizes, both themes → `docs/ui/audit/design-critique.md`.
- Interface guidelines review with `web-design-guidelines` (haiku) → `docs/ui/audit/interface-guidelines.md`.
- React state and effects review with `vercel-react-best-practices` (haiku) → `docs/ui/audit/react-state.md`.
- Orchestrator merges them into `docs/ui/audit/README.md`: one ranked backlog that the later WPs pick from.

### WP1 Design direction and system (R2, sonnet)

- `docs/ui/DESIGN.md`: the chosen direction (type, scale, palette, radius, density, elevation, motion, data display) with rationale.
- `packages/ui`: new tokens; primitives for page header, sidebar layout, table, data list, stat, tabs, toolbar, dialog and drawer, skeleton, toast, empty and error states; restyled existing ones. Tests for each.

### WP2 Shell and navigation (R3, sonnet)

Persistent sidebar with an idea switcher and the idea's stages, breadcrumbs and page headers, a responsive drawer under 900 px, the chat panel as a docked side sheet, a theme control that fits.

### WP3 Client state (R2, parallel with WP1, sonnet)

Fix what the React audit finds in `src/state/**` and feature hooks: effect misuse, stale caches, refetch and polling rules, optimistic updates, focus and scroll restoration on navigation.

### WP4–WP7 Screens (R4, sonnet, one PR each)

- WP4 Workspace and Settings.
- WP5 Agent desk and Report (scores, findings, sources, gate).
- WP6 Versions, Q&A and Profile.
- WP7 Chat panel and Prototype, Build plan, Launch.

### WP8 Responsive, accessibility and visual checks (R5, sonnet + haiku)

Fix the remaining audit items; add Playwright screenshot checks at 390/768/1440 in both themes to the E2E; re-run the three audits and record the before/after in `docs/delivery/progress/phase-6.md`.

## Exit gate

`pnpm check`, `pnpm smoke`, E2E with screenshot checks, the three audits re-run with no P0 and no P1 left open, and every screen verified in the running app.
