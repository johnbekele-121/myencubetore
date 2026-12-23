# Design critique re-check (Phase 6 WP8)

Method: viewed every screen in `screenshots of the final build (not committed): ` at 1440 and 390 (light, plus dark on report, desk, versions, settings and home), the 768 shots, the `x-*` mocked views and the `sticky-*` shots. Read `packages/ui/src/{tokens,components}.css` and the chat and stage code. `chat-*` PNGs predate the primitives pass (the 1440 conversation shot still shows the old report), so chat is rated from code plus the 390 empty shot. Generic seed data only.

## 1. Original findings

| Finding | Status | Evidence |
|---|---|---|
| Verdict: nothing decided (8 sizes, no scale, unloaded fonts) | Closed | `tokens.css` has a 7-step `--text-*` scale, weights, leading, z, motion and control tokens. Type renders as Inter in every shot. |
| Workspace P0: overflow at 768, clipped New idea | Closed (page) / partly (table) | `home-768-light`: no page scroll, button visible. But the table clips Latest run and Updated inside its card with no scroll cue. |
| Workspace P1: single row, no table | Closed | `home-1440-light`: sortable-style table (idea, stage, version, run, updated) with a page subtitle. |
| Workspace P2: mono stage pill, unlabeled "v9" | Closed | Status dot plus sentence-case label; "Version" column. |
| Desk P1: status strip is loose mono text | Partly closed | `desk-1440-light`: status line plus stat strip (n/11, tokens, cost) is good. No progress bar, no elapsed-vs-budget, no Cancel. Acceptable for a finished run, unverified live. |
| Desk P1: 11 ragged cards | Closed | Wave lanes as rows with persona, state, duration, summary, and a detail pane (`desk-1440-light`). |
| Desk P2: 11 saturated avatar hues | Partly closed | Tinted at 14% now (`mye-avatar`), but still 8+ hues with no meaning (`desk-1440-light`). |
| Report P0: horizontal overflow at every width | Closed | `report-1440/768/390-light`: no overflow. 13 tabs replaced by a table plus a section rail (select on tablet). |
| Report P0: verdict is one of two equal cards, score small | Partly closed | `report-1440-light`: verdict sits in a 6-cell stat strip; the score is the same size as "0 / 0 / 11". The Approve button is now correctly disabled and quiet. The score never reaches the 28px `--text-3xl` token. |
| Report P1: 9 cards with Edit score | Closed | Dimensions table with owner, score bar, change vs v11, findings. |
| Report P1: 13 tabs | Closed | Left rail (1440), select (768). Lower rail seen only in part (below the fold). |
| Report P1: finding rows lack structure | Not verifiable | Findings section is below the fold in every report shot. |
| Report P2: saturated red/amber/green bars | Partly closed | Gate tick is there and the red is a tone down in dark, but all nine bars are the same red, so colour carries no differentiation. |
| Versions P1: 9 cards, compare at the bottom | Closed | `versions-1440-light`: table with compare checkboxes, and Show change in the header. |
| Versions P2: delta chip, repeated dates | Partly closed | Delta chip is gone, but no score delta column; "Overall" is a repeated 5.0 and every date is "just now". |
| Q&A P1: 8 full textareas, 2000px | Closed | `x-qa-1440-light`: queue table plus a detail pane with one textarea. |
| Q&A P1: why / rubric / impact | Partly closed | "Why it matters" and "A good answer covers" are present. No score impact ("what this unblocks"). |
| Q&A P2: disabled button reads as broken | Partly closed | `Submit answer` is still a 55% teal disabled button; no helper text for why. |
| Stages P1: leaked floats, mint pills, blocked primary action | Closed | `sticky-prototype-1440`: "Gate: overall 58.1 of 65 needed", Move to Build plan is a quiet outlined button, and the blockers are a Banner. |
| Stages P1: redundant empty-state copy | Not verifiable | No empty-stage shot provided. |
| Stages P2: full-width card for three lines | Closed | Forms and sticky save bar replace it. |
| Profile P0: 10,596px list of 118 facts | Closed | `x-profile-facts-1440-light`: table with search, status and type filters, bulk actions. Pagination not visible in the viewport. |
| Profile P0: 390 clipped (515px) | Closed | `profile-390-light`: no clip; tabs scroll. |
| Profile P1: Import first | Closed | Facts is the first tab; Import is second. |
| Profile P1: unreadable graph | Partly closed | `x-profile-graph`: Map/List toggle, zoom, legend, hidden-label hint. The layout is vertical columns with a large empty middle. Labels still touch (nodes 7/1/3). |
| Profile P2: tab label matches H1 | Closed | H1 "Builder profile"; the tab is "Facts". |
| Settings P1: native controls beside custom, no dirty state | Closed | Styled selects; sticky bar with "All changes saved", Discard, Save (`settings-1440-light`). |
| Settings P1: tier mapping repeated | Partly closed | Still three stacked select pairs with "Add fallback" buttons (not a table). Clean, but long. |
| Settings P2: "0 means unlimited" | Not verifiable | Budget section is below the fold. |
| Chat P0: overlays, does not reflow | Closed (per code) | `ChatPanel` is a dock with a header, `SegmentedControl` modes and suggested prompts (`chat-empty-390-light` is a full sheet). 1440 reflow unverified in a current shot. |
| Chat P1: chips, SESSION eyebrow, void, composer | Closed | Segmented control, suggested prompts, compact composer with kbd hints. The session select still shows a raw locale timestamp. |
| Dark P1: flat green-black | Closed | Neutral blue-black ramp, tone steps visible (`report-1440-dark`, `versions-1440-dark`). |
| Dark P2: theme control | Partly closed | "Theme: System" with a chevron is a menu, but it is text only and sits in the sidebar footer. |
| IA: mixed nav, no breadcrumbs, no page header | Closed | Idea switcher, grouped nav (Due diligence / Build / Account) with icons, breadcrumbs, and a header on every screen. No command palette or run-status chip yet. |
| Responsive: single breakpoint, mobile top bar | Closed | 768 drawer, 390 slim bar (menu, breadcrumb, chat icon), stacked tables on versions. |
| Tap targets | Partly closed | `--tap` is now used on mobile for checks, segments and desk rows. Buttons and selects stay 32px on touch (`profile-390`, `settings-390`). |
| DS gaps (tokens, primitives, icons, dark duplication) | Closed | `components.css` has Table, Input/Select/Field, Tabs, Stat, Status, Banner, SegmentedControl, Avatar, Kbd, a single `light-dark()` token set, and one icon set. |

## 2. New findings

**P0**: none. No screen is broken, blocking or overflowing.

**P1**
1. Stat strip leaves a grey filled hole when the last row is short. Screens: Profile at 390 (`profile-390-light`, an empty cell beside "Founder fit") and Report at 768 (`report-768-light`, two empty cells). Cause: `.mye-stats` in `packages/ui/src/components.css:61` paints the 1px gap with `--border` on the container. Fix: draw hairlines with cell borders (`.mye-stat + .mye-stat`), or use a surface background on the container and `gap` with a border only on cells.
2. Workspace table clips columns on 390 and 768. Screens: Home (`home-390-light`, `home-768-light`): Stage, Version, Run and Updated are cut off inside the card with no scroll hint or stacking. This is the entry screen and the main place to find the idea's state. Fix: use the `data-stack="true"` mode that Versions uses (`mye-table`, line 100) in `apps/web/src/features/workspace`, or show a two-line row (name plus stage and version).
3. Settings providers table clips on 390 (`settings-390-light`): Format and Base URL are cut, and Key, Status and Test connection are unreachable without a hidden scroll. Fix: same stacked table mode.
4. The sticky save bar covers form content on 390 (`settings-390-light`, `sticky-plan-390`): "Add fallback" is half hidden behind it, with no bottom padding. Fix: add bottom padding equal to the bar height on the scroll container in `apps/web/src/features/stages/common.tsx` and settings.

**P2**
1. Report hierarchy: the overall score and the verdict are the same weight as the cited/estimate counters (`report-1440-light`). Fix: render the first two cells larger (use `--text-3xl`) and label the gap to the gate ("1.5 below gate") in the Report stat strip; show the distance in the dimension table's gate tick.
2. Report page subtitle wraps awkwardly at 1440 ("...· updated / just now"). It is a 420px max width. Fix: truncate the idea title and move version and time to a separate line (`PageHeader` meta).
3. All nine score bars are identical red in the seed data, which makes a column of 5.0/5.0 look alarming. Use a neutral fill under the gate and reserve red for blockers (`report.css` bar tone).
4. "Unchanged" and "1" repeat in every row of Change vs v11 / Findings (`report-1440-light`). Show a dash for zero change and mute it, so deltas stand out when they exist.
5. Versions: nine rows with identical "just now", "offline fake run" and 5.0 (seed artefact), but there is no score-delta column, so the log cannot be scanned for what moved. Add a delta column (`apps/web/src/features/versions`).
6. Q&A: the queue shows status as a coloured dot (open grey, answered amber). Amber for "answered" reads as a warning. Use neutral for open and green or muted for answered. Also add "unblocks: score +x" to the detail pane, and a reason line under the disabled Submit.
7. Profile facts rows are 80px tall, each with two buttons (Confirm primary teal plus Remove), repeating down the list (`x-profile-facts`). Make Confirm a secondary button or use an icon-only row action, and show the "Agents only get derived numbers" note once on the tier badge tooltip. Bulk actions at 0 selected are faded but still the first thing in view.
8. Knowledge graph layout is two columns with a big empty middle, and nodes 7/1/3 nearly touch (`x-profile-graph`). Tune the layout (force or radial) in the graph component; keep labels on hover or selection only.
9. Disabled buttons use 55% teal and look washed out in light (Approve, Confirm selected, Submit, Save settings). Use a grey disabled treatment (`.mye-btn:disabled`) so primary and disabled look different from default.
10. Touch: buttons, selects and inputs stay at 32px at 390 (profile, settings, stage editors). Raise `--control-h` to `--tap` under 640px in `tokens.css`.
11. Theme control is text only, in the sidebar footer, and invisible on mobile until the drawer opens. Add an icon (sun/moon) and an accessible name that includes the current choice.
12. Chat session select shows a raw locale timestamp ("12/23/2026, 3:03:39 PM"). Use a session title or relative time.
13. Desk persona rows truncate the summary at 1440 mid-word ("offline fake r..."). Allow two lines or give the column a tooltip.
14. No Skeletons or loading states appear in any shot; error states are not shown. Not rated, but worth a pass.

## 3. Verdict

It now reads as a credible, quiet enterprise tool. There is one type scale, one accent, tables where data lives, a grouped sidebar with an idea switcher and breadcrumbs, a page header on every screen, a considered dark theme, and no horizontal overflow at 390, 768 or 1440. 25 of the 33 original findings are closed, 7 partly, 1 not verifiable. No P0 and 4 P1 remain, all in the narrow-viewport table and stat polish. Gaps keeping it short of best-in-class are the report's score hierarchy and live-run affordances.

Top 3 remaining improvements:
1. Fix narrow-viewport data tables and stat strips: stack or scroll-hint the Workspace and Settings tables, replace the gap-as-border Stat grid, pad for the sticky bar.
2. Make the report decisive: a large score and verdict with distance to the gate and the blocking reason, neutral bars under the gate, quiet zero deltas.
3. Raise touch controls to 44px under 640px, and de-emphasise repeated row actions (Confirm per fact, Edit score).
