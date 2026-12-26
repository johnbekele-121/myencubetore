# Design direction and system (Phase 6 WP1)

Mode: Impeccable "Operate". myencubetore is an operator tool: people read verdicts, compare numbers and confirm actions, often for hours. The interface should be calm, dense and precise. It gets its identity from the data (score bars with a gate tick, status dots, tables), not from decoration.

Inputs: `docs/ui/audit/design-critique.md` (sections 1, 5, 6) and the ranked backlog in `docs/ui/audit/README.md`.

Rules that follow from the product: no gradients, no emoji, no glow or hard shadows, no eyebrow labels, no uppercase mono pills, no side-stripe borders, no nested cards, no hero-metric cards, no icon-heading-text card grids.

## 1. Type

**Family: Inter Variable, self-hosted, plus the system monospace for ids and code.**

- Package `@fontsource-variable/inter` (OFL-1.1, v5.3), imported from `packages/ui/src/tokens.css`. The woff2 files are emitted into `apps/web/dist/assets`; nothing is fetched at runtime and there is no CDN, so the lean-local rule holds (no network, no extra process).
- Why a font and not the system stack: the audit found the declared fonts never loaded, so the app rendered in whatever the OS offered and looked different on every machine. An operator tool lives on numbers, and Inter has tabular figures, a large x-height at 13 to 14 px and consistent metrics across platforms, so tables align and screenshots are comparable. One variable file covers weights 100 to 900, so there is one family, not several.
- Cost: the browser downloads only the subsets a page uses. English text needs `latin` (48 KB). `latin-ext` (85 KB) loads only when such characters appear. The other subsets (cyrillic, greek, vietnamese) are in `dist` but are not downloaded unless needed. The font is declared with `font-display: swap`, and the fallback stack is `system-ui` so the swap is small.
- The old display face (Bricolage Grotesque) and IBM Plex are removed. There is no display face: hierarchy comes from size and weight.
- Monospace (`ui-monospace`, SF Mono, Menlo, Consolas) is only for code, hashes and ids that a user must copy. It is not a "technical" costume and never uppercase.

**Scale (fixed steps, rem on a 16 px root, 1.125 ratio rounded to whole pixels):**

| Token | Size | Line height | Use |
|---|---|---|---|
| `--text-xs` | 12 | 16 | metadata, captions, table headers, badges |
| `--text-sm` | 13 | 18 | tables, dense lists, buttons in `sm` |
| `--text-md` | 14 | 20 | body, controls, nav |
| `--text-lg` | 16 | 24 | section and card headings |
| `--text-xl` | 20 | 28 | dialog title, page title under 640 px |
| `--text-2xl` | 24 | 32 | page title, stat value |
| `--text-3xl` | 28 | 36 | the verdict number only |

**Weights:** 400 text, 500 labels, buttons, nav and table headers, 600 headings. Nothing above 600. Headings from 20 px up use letter-spacing -0.01em (page title -0.015em); everything else is 0. Body measure is capped at 72 ch (`PageHeader` description), prose at 60 ch. Numbers use `font-variant-numeric: tabular-nums` in tables, stats, badges and score values.

## 2. Colour

Cool grey neutrals with a faint blue tint, one desaturated teal accent. Every colour is written once as `light-dark(light, dark)` in `tokens.css`. The theme follows `prefers-color-scheme`; the app forces it with `data-theme="light|dark"` on `<html>` (see `apps/web/src/app/theme.ts`), which only sets `color-scheme`. There is no second copy of the dark values. `light-dark()` needs Chrome 123, Safari 17.5 or Firefox 120 (all 2024); older browsers get no colours, which is acceptable for a local tool.

| Role | Token | Light | Dark |
|---|---|---|---|
| Canvas (page) | `--canvas` | `#f6f7f9` | `#0d1014` |
| Surface 1 (cards, tables, topbar, inputs) | `--surface` | `#ffffff` | `#14181e` |
| Surface 2 (sidebar, table header, sunken, hover base) | `--surface-2` | `#eef0f3` | `#1a1f26` |
| Border | `--border` | `#dde1e7` | `#262c35` |
| Border strong (controls) | `--border-strong` | `#c3c9d2` | `#343b46` |
| Text | `--text` | `#14181f` | `#e6e9ee` |
| Muted text | `--text-muted` | `#5a6472` | `#9aa3b0` |
| Accent | `--accent` | `#0f6f66` | `#4cb5a8` |
| Accent hover | `--accent-hover` | `#0b5c54` | `#6cc5ba` |
| Accent soft (selection) | `--accent-soft` | `#e3f0ee` | `#15302d` |
| On accent | `--on-accent` | `#ffffff` | `#06201c` |
| Good / warn / crit | `--good` `--warn` `--crit` | `#1f7a4a` `#9a5b00` `#b42d22` | `#5cc48a` `#e0a64a` `#ef7b70` |
| Status tints | `--good-bg` `--warn-bg` `--crit-bg` | `#e6f2ea` `#f8eddb` `#f8e3e0` | `#14291d` `#2c2210` `#31191a` |

Contrast (computed against the surface it sits on): text 17.8:1 in light; muted text 6.0:1 on surface and 5.25:1 on surface 2 in light, 7.0:1 and 6.5:1 in dark; accent text and primary button 6.0:1 in light, 7.2:1 in dark; status text on its tint at least 4.6:1 (light) and 6.0:1 (dark). Muted text is the lowest text step: there is no "subtle" grey below 4.5:1, and disabled controls use 50% opacity.

Rules:
- Accent is for primary actions, selection, the active nav item and focus. It is never decoration, and avatars are tinted neutrals, not 11 hues.
- Status colours (good, warn, crit) are only for verdicts, grounding and run state. They are never a section style or a button accent (the danger button is the one exception: crit is its meaning).
- Status is shown as a 6 px dot plus a label (`StatusDot`), or a tinted `Badge` where a count or short label sits inline. Colour is never the only carrier: the label or a sign always repeats it.
- Dark is a first-class theme with its own tone steps (canvas darker than surface darker than surface 2), so layers are separated by lightness and a hairline, not by shadow.

## 3. Shape, space, controls

- **Radius:** `--radius` 6 px (controls, cards, dialogs, menus), `--radius-sm` 4 px (badges, kbd, small buttons, table sort, menu items), `--radius-pill` 99 px only for avatars and true toggles. Tabs have none.
- **Space (4 px base):** `--space-1..7` = 4, 8, 12, 16, 24, 32, 48. Nothing else. Tight groups use 4 to 8, related blocks 12 to 16, sections 24 to 32 (more space above a heading than below it). Page gutters 16 px; content max width 1280 px (`--content-max`), tables may use the full width.
- **Controls:** `--control-h` 32 px (28 px for `sm`) on desktop. Under 640 px both become 44 px (`--control-h`, `--control-h-sm`, `--tap`), so every button, input, chip, tab, menu item and nav item is a 44 px target on a phone. Inputs are 14 px text so iOS does not zoom.
- **Layout parts:** sidebar 232 px (`--sidebar-w`), topbar 48 px (`--topbar-h`). Below 900 px the sidebar is an off-canvas overlay with a scrim.
- **Elevation:** borders define surfaces; cards have no shadow. One shadow, `--shadow-overlay`, for dialogs, drawers, menus and toasts. The old `--shadow` is now `none`, and `--shadow-lg` aliases the overlay shadow.
- **Focus:** a 2 px solid ring in `--focus` with a 2 px offset, on every interactive element, visible on keyboard focus only (`:focus-visible`). Inputs also change their border to the focus colour.
- **z-index:** `--z-sticky` 10, `--z-nav` 30, `--z-overlay` 50, `--z-toast` 60. Native `<dialog>` uses the top layer.

## 4. Motion

120 to 180 ms (`--dur-fast` 120, `--dur` 160, `--dur-slow` 180) with an exponential ease-out (`--ease`). Only for state: hover and press colour, tab underline, dialog and drawer entry (fade or 24 px slide), sidebar slide, tooltip fade. Ambient motion is limited to the running-agent dot pulse, the spinner and the skeleton pulse (opacity only). No page-load choreography, no layout animation. `prefers-reduced-motion: reduce` removes the pulses and transitions, and the entry animations are only declared under `no-preference`.

## 5. Icons

Lucide through one wrapper, `Icon` from `@mye/ui` (ISC, `lucide-react` 1.96). 16 px by default, stroke 1.75, `currentColor`. Names are a curated list (`ICON_NAMES`, about 50) so each icon has one meaning across the app and the bundle only contains the ones used. Screens never import `lucide-react`. Icons are decorative (`aria-hidden`) unless a `label` is given. Grounding gets its own glyphs: `quote` = cited, `graph` = graph, an estimate glyph is added with the Report rebuild. Bundle impact: the main chunk went from 275.6 KB to 289.5 KB raw (93 KB gzip) with the icons and all new primitives together, so the icons are a small part of that. The 50 MB `node_modules` size is install time only.

## 6. Data display

- Lists of records are tables (`Table`), not stacks of cards. Cards are only for independent objects, and never nest.
- Numbers are right-aligned, tabular, rounded for display (one decimal for scores, group separators for money and tokens) and carry units in the header. The client formats; it never computes scores (engine rule).
- Status is dot plus label. Deltas show a sign and a label ("+0.4 vs v3"), not colour alone.
- Never show a raw id or an unrounded float. Use the entity's name; if an id must be copyable, show it in `--font-mono` in a secondary column.
- Times are relative ("3 h ago") with the exact timestamp in `title`.
- A table scrolls inside its own container (`Table` wraps it in a focusable region), so a narrow screen scrolls the table and never the page. Sticky header is opt-in (`stickyHeader`).
- Empty rows and empty states say what is missing and what unlocks it.

## 7. Content

Sentence case everywhere: headings, buttons, tabs, badges, table headers. No uppercase, no letter-spaced mono labels, no eyebrows above headings. Buttons name the action ("Approve for prototype", "Delete document"), never "OK". Errors give the cause and the fix. Confirm dialogs state what happens and whether it can be undone.

## 8. Tokens at a glance

`tokens.css` keeps the old names working as aliases so current screens render with the new system: `--bg`=`--canvas`, `--panel`=`--surface`, `--ink`=`--text`, `--muted`=`--text-muted`, `--line`=`--border`, `--display`/`--body`=`--font-sans`, `--mono`=`--font-mono`, `--heat`=`--warn`, `--hl`=`--highlight`, `--shadow`=none, `--shadow-lg`=`--shadow-overlay`. `--radius-sm` changed from 8 to 4 px and `--radius` from 12 to 6 px (intended). New code should use the new names. The aliases can be deleted when the screens are rebuilt (WP4 to WP7).

## 9. Primitive reference (`@mye/ui`)

Import from `@mye/ui`; styles come from `tokens.css` and `components.css`. Props marked `?` are optional.

**Actions and labels**
- `Button` variant `primary|secondary|ghost|danger`, size `sm|md`, `loading?`, `iconOnly?` (give `aria-label`), plus button attributes.
- `Badge` tone `neutral|good|warn|crit|accent`, `live?`. Status or count label. `Pill` is a deprecated alias.
- `Chip` `selected?` (toggle, `aria-pressed`). A selectable filter or option.
- `StatusDot` tone, `pulse?`, children = label. The standard state display.
- `Kbd` keyboard hint. `Icon` name, `size?`, `label?`. `Avatar` initials, `color?`, size, `label?`. `Spinner` size, `label?`. `Skeleton` `width?`, `height?`, `lines?`.

**Data**
- `Table<Row>` `columns` (`id`, `header`, `cell`, `numeric?`, `width?`, `sortable?`, `rowHeader?`), `rows`, `rowKey`, `label`, `empty?`, `stickyHeader?`, `sort?` (`{id, dir}`), `onSort?`, `isSelected?`.
- `DataList` `items` (`label`, `value`), `layout` `inline|stacked`.
- `Stat` `label`, `value`, `delta?`, `tone?`, `highlight?`, `anchor?`; `StatGroup` joins several with hairlines. `Kpi` wraps `Stat` for existing screens.
- `ScoreBar` `value`, `max?`, `gate?`, `label`. `Card` `title?`, `actions?`, `tone?`, `as?`, flat and bordered.
- `EmptyState` `title`, `description?`, `action?`. `ErrorState` `title?`, `message?`, `details?`, `onRetry?`.

**Forms**
- `Input`, `Textarea`, `Select` (native, styled) with `invalid?` and native attributes.
- `Field` `label`, `hint?`, `error?`, `required?`, one control as child. It sets `id`, `aria-describedby` (hint and error), `aria-invalid` and `aria-required`, and announces the error (`role="alert"`).
- `QuestionCard` `question`, `why?`, `kind` `single|multi|text`, `options?` (`value`, `label`, `description?`), `allowOther?`, `selected`, `text`, `onChange({selected, text})`, `disabled?`, `answered?` + `onEdit?` (collapsed: question, chosen answer, Edit), `extra?` (content under the options), `formatValue?`, and pass-through `data-*` props `optionProps(value)`, `otherProps`, `editProps` (the app supplies `data-anchor`; the package never builds anchors). Single is a radio group, multi a group of checkboxes; the options are real inputs laid over styled boxes, so keyboard, labels and 44 px targets come from the platform. The free-text field is always rendered when allowed, so it causes no layout shift. For `single` and `text` a typed text and a chosen option exclude each other. It knows nothing about ideas; any question flow can use it.
- `Toolbar` `label` (named group), `ToolbarSpacer`. `Tabs` `items`, `label`, `value?`, `defaultValue?`, `onChange?` (roving arrows, Home/End).

**Page structure**
- `AppFrame` `sidebar`, `topbar`, children (main), `sidebarOpen?`, `onSidebarClose?`, `mainId?`. Includes the skip link and the off-canvas behaviour under 900 px.
- `NavSection` `label?` and `NavItem` `active?`, `icon?`, `badge?`, `component?` (pass a router link), `href`. `aria-current="page"` on the active item.
- `PageHeader` `title` (h1), `description?`, `actions?`, `breadcrumbs?`, children (secondary row, e.g. tabs). `Breadcrumbs` `items` (`label`, `href?`), `renderLink?` for the router.

**Overlays**
- `Dialog` `open`, `onClose`, `title`, `description?`, `footer?`, `dismissOnBackdrop?`. Native `<dialog>` opened with `showModal()`: modal, Esc closes, Tab wraps, focus returns to the opener. Mounted only while open.
- `ConfirmDialog` `open`, `title`, `description?`, `confirmLabel`, `cancelLabel?`, `tone` `default|danger`, `busy?`, `onConfirm`, `onCancel`. Focus starts on Cancel; backdrop never confirms. Use it for destructive actions and for agent actions with `requiresConfirm`.
- `Drawer` (alias `Sheet`) `open`, `onClose`, `title`, `side` `right|left|bottom`, `footer?`. Use `bottom` on phones.
- `Menu` `label`, `items` (`id`, `label`, `onSelect`, `icon?`, `disabled?`, `tone?`), `iconOnly?`, `align?`. Menu button pattern: ArrowDown/Up open on first/last item, arrows, Home/End, Esc returns focus, Tab and outside click close. The list is `position: fixed`, so a scrolling table does not clip it.
- `Tooltip` `content`, one focusable child (gets `aria-describedby`). Hover and focus, Esc dismisses. Supplementary text only.
- `ToastProvider` and `useToast().push({message, tone?, durationMs?})`.

## 10. Not decided here

Screens, IA and chat dock are rebuilt in WP2 and later. This WP only changes tokens and primitives; existing screens pick up the restyle. A command palette, Checkbox/Switch/Radio, SegmentedControl, Timeline and Banner are not built yet.
