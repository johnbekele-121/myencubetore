# Design critique: myencubetore web app (Phase 6 WP0)

Mode: Operate (Impeccable). Method: read-only browse of http://127.0.0.1:5173 at 390x844, 768x1024, 1440x900 (light, plus dark at 1440), plus a read of `packages/ui/src/{tokens.css,components.css,index.tsx}`, `apps/web/src/app/{app.css,Shell.tsx,nav.ts}` and the feature CSS. Single context (no sub-agents, no detector run). Screenshots are in `/tmp/mye-ui-audit/shots/` and are not committed. No user content is quoted below.

## 1. Verdict

It reads as amateur because nothing is decided. There are about 8 font sizes between 11 and 24px (13px is used 32 times) with no scale. Every surface is the same white card with a 12px radius, a shadow and a border. Mono uppercase pills and chips (DONE, ESTIMATE, CITED, WAVE 0, STAGE: ...) are used for status, labels and categories alike, so they are noise. Colour is a teal accent plus a green tint on the page and sidebar, with red, amber and green all used at full saturation inside the same card. Density is consumer-sized: 36-44px controls, 24px page padding, and cards where a table or list belongs. Rhythm is inconsistent (the page title sits 16px above content on one screen and 40px on another). The only "icons" are coloured initial circles, and nav is text only. Hierarchy is weak: the page H1 is the loudest element on every screen, while the verdict, the run state and the next action are small. Copy leaks implementation (unrounded floats, raw ids, "Blocking the move to Prototype:"). The declared fonts (Bricolage Grotesque, IBM Plex) have no `@font-face` and are never loaded, so the app renders in OS fallbacks and the type system the tokens describe does not exist.

## 2. Per screen

### Workspace `/` (home-1440.png, home-768.png, home-390.png)
- P0: at 768 the page scrolls horizontally (scrollWidth 1299 vs 768). The idea row is `nowrap` and the shell grid has no tablet rule below 760px. The New idea button is clipped (home-768.png).
- P1: a lone single-line row in an empty canvas. There is no table (name, stage, score, version, updated), no sort or filter, and no row-level actions. Raw free text is the only identifier.
- P2: the stage pill is mono uppercase on a mint background, and "v9" is unlabeled. The page has no subtitle or count.

### Agent desk (desk-1440.png, desk-390.png)
- P0: none visible. The mobile layout holds up.
- P1: the status strip ("Run DONE Tokens in ... Cost ...") is mono text at 13px, loose, and the label/value contrast is poor. It is the key live-ops readout and should be a fixed run header with progress (n/11), elapsed time, spend against budget, and Cancel and View report as real buttons. "View report" is a bare link floating at the far right, outside the 1440 content column alignment.
- P1: 11 cards in a ragged 3-column grid (3, 2, 2, 1 cards) under "WAVE 0..4" mono headings. Eleven identical done cards give no information scent. Use a compact row or lane per wave with persona, state, duration, tokens and last tool call, expandable. Live activity (the point of the desk) has no place on the card.
- P2: avatar colours are 11 saturated hues with no relation to the palette. They are decorative colour that carries no meaning, which breaks "accent for state only".

### Report (report-1440.png, report-1440-dark.png, report-390.png, report-tab*-*.png)
- P0: horizontal overflow at every width (scrollWidth 1741 at 1440). The 13-tab strip and the grid refuse to shrink (`min-width` missing), so the gate verdict card hangs off the right edge and the topbar stops at 1440 while the page continues. With the chat open the verdict is hidden behind the dock (chat-1440.png).
- P0: the verdict gate is the product's decision point, yet it is one of two equal cards, and the "Approve -> Prototype" button is shown (disabled) in an outlined red box next to a "5.4" at 21px. The score needs to be the largest object on the page, with distance to the gate, the blocking reasons and the next action stated beside it.
- P1: 9 dimension cards, each with title, bar, number, owner and an "Edit score" button. That is 9 repeated buttons for a rare action. Replace with one table (dimension, score bar vs gate, delta vs previous version, owner, finding count) with the edit action in a row menu.
- P1: 13 horizontal tabs (Summary, 9 dimensions, Persona assessments, Sources, Assumptions). A tab strip that long is a hidden nav. Dimensions are a filter, not tabs: use a left rail inside the report or a filter, and keep 3-4 real tabs (Overview, Findings, Sources, Assumptions).
- P1: finding rows are 5 findings x (text, persona in tiny grey, grounding pill, note). The grounding pill (ESTIMATE amber, CITED grey) is the only structure, so every row looks the same. Use a dense table with columns for dimension, claim, grounding (icon + short label), source count and persona, with the claim at 14px and metadata at 12px.
- P2: score-bar colours red, amber and green at full saturation all sit at once (5.0, 6.0, 4.5), and the gate tick is a 2px black line with no label. Mute them (a single hue plus a marked threshold).

### Versions (versions-1440.png)
- P1: 9 near-identical bordered cards for a log. This should be a table or timeline: version, summary, actor, score delta, time, with a diff action. The "Compare ... with ... Show change" form is at the bottom, below the fold, as the primary task. Move it to the header, or add row checkboxes.
- P2: "Version 1" bold plus a title on one line, then a mono id, a delta chip and a date. Dates are repeated on every row, and the delta chip has no tone (up/down/flat).

### Q&A (qa-1440.png)
- P1: 8 open questions each carry a full textarea, a counter and a disabled submit, so the page is 2000px tall with the same block repeated. Show a queue (question list left, answer pane right) or collapse all but the active one.
- P1: "Why" is grey 12px text and the rubric is a numbered list, both visually equal. The question (bold) is correct. The persona avatar is the only identity cue. Show "N open / N answered" and what the answer unblocks (score impact), which is the reason to answer.
- P2: "0/4000" in mono and a disabled teal button at 55% opacity read as broken rather than empty.

### Prototype / Build plan / Launch (prototype-1440.png)
- P1: three screens share a gate card with leaked copy: an unrounded float (5.4111...), "STAGE: DUE DILIGENCE" in a mint pill, "Blocking the move to Prototype:" in amber, then a primary "Move to Prototype" button that cannot succeed. A blocked action is the most prominent control. Use a stage stepper (Idea > Diligence > Prototype > Plan > Launch) with the current gate status, and disable or demote the move button while it is blocked.
- P1: a dashed empty state with a disabled button and a hint above it ("Generating opens once ...") that says the same thing as the empty state. Say what unlocks it and link to the blocker.
- P2: the card is full width (1170px) for three lines of content.

### Profile (profvp.png, profgraph.png, profvp390.png; profile-1440.png is 10,596px tall)
- P0: the page is 10,596px tall because 118 facts render as one unpaginated, non-virtualised list (the list also appears to repeat in the full-page capture; verify). 119 interactive elements are under 32px high. It needs a table with search, tier and status filters and pagination or virtualisation.
- P0: at 390 content is clipped on the right (scrollWidth 515): the Tiers card text and import form cut off (profvp390.png).
- P1: the Import tab is the first tab and shows a tier legend, a 5-row textarea, then documents, then pending review, then the full fact list. The primary ongoing task (review and confirm facts) is at the bottom. Split into Facts (table, pending first), Sources/Import, Graph, Coverage, Agent context.
- P1: the knowledge graph (profgraph.png) is unreadable. Labels overlap at the edges, 114 nodes are all labelled and clipped, and nothing has hover, focus, a selection panel or a type legend beyond 3 colours. Render labels only on hover or selection, cluster by type and add pan/zoom and a detail drawer.
- P2: tab labels do not match the page ("Builder profile" is both H1 and first tab).

### Settings (settings-1440.png)
- P1: native selects and inputs at default OS styling sit next to custom buttons (visible mismatch). The 1170px column is left aligned with an empty right 270px. "Save settings" is a faded button at the bottom of a long form, with no dirty-state indicator. Provider credentials show "...." plus 4 characters, which is fine, but "Override" and "Test connection" are same-weight buttons.
- P1: Tier mapping repeats the same select pair three times. A table (tier, provider, model, fallbacks) is clearer, and budget fields should show spend against the limit.
- P2: "0 means unlimited" in helper text for a spend limit should be a labelled toggle.

### Chat panel (chat-1440.png, chat-768.png, chat-390.png)
- P0: opening it does not reflow the page. It overlays 360px of content (the Report verdict is hidden) because the page is already overflowing. At 390 it is fixed over everything.
- P1: the mode chips (Chat, Ask a persona, Ask all, Navigator) are pill chips of a different style from the tabs, and "SESSION" is a mono eyebrow label above a native select. The empty transcript is a 550px grey void with a 13px hint. The composer is a pale textarea with a faded Send and "0/4000". Replace with a header (title, mode segmented control, session menu), suggested prompts in the empty state, and a compact composer.

### Dark theme (report-1440-dark.png)
- P1: works mechanically (tokens flip) but is a flat green-black with the same borders, so card edges, not tone steps, separate layers. The red outline on the verdict is the brightest thing on the page. Dark is the right default for an ops tool and needs a deliberate neutral ramp.
- P2: the theme control is a text button ("Auto/Light/Dark") that cycles, with no icon or menu.

## 3. Navigation and IA

Current: one brand bar (brand, raw idea id pill, Profile, Settings, Chat, Theme) over a 220px left list of 8 flat items (Workspace plus 7 idea stages) that mixes global and per-idea scope. The idea is only implied (last-used id in localStorage, shown as a raw id), so Settings and Profile still show idea stages. There are no breadcrumbs, no page header pattern (each screen invents its own H1 plus content), no status in the nav, and the chat is a global overlay toggle in the top bar.

Target:
- Left sidebar, 232px (collapses to 56px icons), two groups. Top: an idea switcher (name, stage, score, with search; "New idea"). Below it, per-idea items with icons: Overview (new: verdict, next action, run status), Desk, Report, Versions, Q&A (with open-count badge), then a "Build" group (Prototype, Plan, Launch) shown with lock state and a stepper-like progress. Bottom, global: Profile, Settings, theme, help. Remove them from the top bar.
- Slim top bar (48px): breadcrumb (Ideas / name / Report / tab), a global command palette (Ctrl-K: jump to idea or screen, which also serves the "nav" chat mode), run status chip (live count of running agents, spend today), and a Chat button.
- Page header on every screen: title, one-line status (stage, version, last run), primary action right, optional secondary row for tabs. Same height and spacing everywhere.
- Chat: a resizable right dock (pushes content, 360-480px; remembers state) at >=1200px, a sheet/drawer below. It needs context chips ("Report / dimension / idea") so the agent-cursor and anchors keep working. Keep it mounted as now.
- Report: left in-page rail for dimensions, Summary/Findings/Sources/Assumptions as the only tabs.
- Mobile: bottom bar with 4 items (Ideas, Idea, Chat, More) or a drawer, not a "Menu" button that reveals a wrapped chip grid.

## 4. Responsiveness

- Single breakpoint (760px). No tablet layout: the 220px sidebar plus content at 768 overflows (home-768, report-768, qa-768).
- 390: top bar wraps to two rows (Menu, brand, Profile, Settings, then Chat, Light) and eats ~95px of a 844px screen. The nav is hidden behind a button, so the current location is invisible. The idea pill is hidden.
- Horizontal overflow (scrollWidth > clientWidth): Report 1509 at 390, 1741 at 768 and 1440; Profile 515 at 390; Workspace 1299 at 768. Causes: grid and flex children lacking `min-width: 0`, a 13-tab strip, `nowrap` rows.
- Tap targets: 3-4 interactive elements under 32px on most screens, 10-13 on Report/Q&A, 119 on Profile (Remove/Confirm style row buttons). Nav links are 40px, buttons 36px, `--tap` (44px) is defined but unused.
- Desk reflows well at 390 (single column). Settings and Q&A are acceptable at 390 but long. Tables do not exist yet, so a responsive pattern is undefined (scroll with a sticky first column, or card-per-row).
- Chat at 390 covers the viewport from y=49 and the topbar Chat button is the only way back.

## 5. Design-system gaps in packages/ui

- Tokens: no type scale (font sizes are literals; `--display`/`--body`/`--mono` point at fonts that are never loaded), no weight, line-height or tracking tokens; one radius (12) and one small (8) plus pill; two shadows; 6 spacing steps (4-32) but features use ad hoc px; no z-index, motion (duration/easing), control-height or density tokens; `--tap` unused; colour has only 6 roles (bg, panel, ink, muted, line, accent) with no surface-2/sunken/raised ramp, hover/active/selected states, or border-strong; `--heat` and `--hl` are single-use.
- Dark mode is duplicated verbatim (media query and `[data-theme=dark]` blocks), so values can drift.
- Missing primitives: Table/DataGrid (sortable, sticky header, dense), Select (styled, native fallback), Input/Textarea/Field (label, hint, error, counter), Checkbox/Switch/Radio, SegmentedControl, Menu/Popover/Tooltip, Drawer/Sheet, Breadcrumbs, PageHeader, Sidebar/NavItem, StatusDot/StatusBadge (distinct from Chip/Pill/Badge), Progress (run), Skeleton, Stat, Timeline, CommandPalette, Icon set (Lucide-style, one stroke weight), Kbd, Banner/Callout, Tabs with overflow handling and arrow-key roving.
- Redundancy: `Pill`, `Badge`, `Chip` and `Box`/`Card` overlap. Pill and Badge are visually the same mono-uppercase 11px capsule; `.mye-box` and `.mye-card` differ only in padding (18 vs 16). Collapse to Badge (status), Tag (category, no caps) and Card/Panel.
- Accessibility: focus ring exists and is good. Contrast of `--muted` on `--bg` should be rechecked (12px grey on a tinted ground). The 11px mono uppercase text is below a legible floor for dense reading.
- Feature CSS (236 lines, 8 files) owns layout and spacing that should be primitives (Stack, Cluster, Grid, Section).

## 6. Direction proposal

1. Character: a quiet, dense instrument panel (Linear, Vercel, Datadog neighbours), not a friendly dashboard. Light and dark equal citizens, dark preferred for the desk.
2. Type: one family. Either the system stack (`system-ui`, `-apple-system`, "Segoe UI", Roboto) plus `ui-monospace` for ids and numbers, with no font loading at all (fits the lean local rule), or a single self-hosted variable sans (Inter or Geist) in `packages/ui` with real `@font-face`. Drop the display face.
3. Fixed rem scale, ratio ~1.125: 12 / 13 / 14 (body) / 16 / 18 / 22 / 28. Page title 22px semibold, section 16px semibold, labels 12px medium sentence case (no mono uppercase eyebrows). Tabular numerals on all figures.
4. Neutral ramp of 8-9 steps with a faint cool tint, a second neutral for the sidebar and toolbars, and one accent (keep teal, desaturated, ~#0f766e light / lighter in dark) used only for primary actions, selection and focus. Semantic red/amber/green reserved for verdict and grounding, shown as a 6px dot plus text rather than a tinted pill.
5. Radius 6px for controls and cards, 4px for tags, no pills except true toggles. Cards used only for independent objects; most content sits in tables, lists and bordered sections with hairline dividers. No nested cards.
6. Density: 32px default control height (28 compact, 40 on touch), 13-14px body, 12px metadata, 8px spacing grid with 4/8/12/16/24/32/48 only, 16px page gutters, 1px borders; page container max ~1280px with full-width tables allowed.
7. Elevation: flat. Borders define surfaces; a single soft shadow only for popovers, dialogs and the chat dock. Remove the shadow from cards.
8. Data display: tables with sticky header, right-aligned tabular numbers, inline score bars with a labelled gate tick, delta arrows with sign (not colour alone), rounded values (one decimal), relative time with title as the exact timestamp, row hover and selection, keyboard row navigation.
9. Status: small dot plus label for state (running with a subtle pulse, done, blocked, failed), one consistent component across desk, versions, Q&A and stages; grounding gets a distinct icon set (quote = cited, node = graph, tilde = estimate).
10. Icons: one 16px stroke icon set (Lucide), used in nav, buttons and status. Persona avatars become monochrome tinted initials or small glyphs, not 11 saturated colours.
11. Motion: 120-180ms ease-out on hover, popovers and the dock slide; the only ambient motion is the running-agent pulse and a progress bar. No page-load choreography. Honour reduced motion (already done). Skeletons instead of centred spinners.
12. Copy: sentence case, plain verbs ("Run due diligence", "Approve for prototype"), no ids or floats in UI, empty states say what unlocks the screen and link to it, errors say cause and fix.
13. Avoid the generic AI tells: no gradient text, no glow shadows, no hero-metric cards, no icon-heading-text card grids, no eyebrow labels, no emoji, no side-stripe borders; the product's identity comes from the data (score bars with the gate tick, wave lanes, grounding marks), not decoration.
