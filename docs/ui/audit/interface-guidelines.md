# Web Interface Guidelines audit: apps/web and packages/ui

Phase 6 WP0. Read-only review. No source file was edited.

- Rules: `.agents/skills/web-design-guidelines/references/command.md` (pinned snapshot, no network fetch).
- App rules: `apps/web/CLAUDE.md` (tokens, anchors, must work at 400px).
- Scope: `apps/web/src/app/*.tsx`, `app.css`; `apps/web/src/features/**/*.tsx` and `*.css` (non-test); `packages/ui/src/index.tsx`, `components/**`, `tokens.css`, `components.css`.
- Method: every file read in full, plus grep for each mechanical rule. Only findings verified in the file are listed.
- Severity: P0 = broken for some users; P1 = important; P2 = polish. No P0 was verified.
- Limits: no browser run. The 400px finding (`app.css:45`) is from the code and needs a browser check. Index.html, `format.ts`, `engine.ts`, `executor.ts` and `layout.ts` are outside the listed scope, so preconnect, font preload and font-display were not checked.
- Checked with no findings: `dangerouslySetInnerHTML`, `onPaste`, `autoFocus` attribute, `transition: all`, `maximum-scale`/`user-scalable`, `<img>` without size, straight quotes in JSX text, click handlers on non-interactive elements, `href="#"` anchors.

Format: `path:line  [severity]  rule  →  fix`

## Accessibility

- apps/web/src/app/Shell.tsx:118 [P1] label-in-name (WCAG 2.5.3): visible "Auto/Light/Dark" is not in aria-label "Theme: …" → make aria-label start with the visible word, e.g. `${label} theme`.
- apps/web/src/features/workspace/index.tsx:188 [P2] async updates: `role` is toggled onto an element that appears with the message → keep an always-rendered `aria-live="polite"` region and set its text only.
- apps/web/src/features/chat/ChatPanel.tsx:289 [P2] async updates: polite live region wraps streamed model text, so every delta is announced → `aria-live="off"` on the log; announce a summary like desk/index.tsx:115 does.
- packages/ui/src/components/Tabs.tsx:80 [P2] ARIA: every tab sets `aria-controls` to panel ids that are not rendered while inactive → set `aria-controls` only on the selected tab, or render inactive panels hidden.
- packages/ui/src/components/Card.tsx:17 [P2] heading hierarchy: Card hard-codes `<h3>`; under the page `<h1>` it skips a level (report/index.tsx:269, 277; profile/CoverageTab.tsx:27) → add a heading-level prop; default to h2 under pages.
- apps/web/src/features/report/index.tsx:210 [P2] heading hierarchy: "Top findings" `<h4>` sits directly under page `<h1>` → use h2/h3 in sequence.
- packages/ui/src/components/Toast.tsx:43 [P2] timing: error toasts (`role="alert"`) auto-dismiss after 5 s by default; workspace/index.tsx:127 pushes one → default `durationMs: 0` for tone `crit`; keep the dismiss button.
- apps/web/src/features/report/parts.tsx:30 [P2] label-in-name: visible "[source N]" is not in aria-label "Open source N" → start the aria-label with the visible text, or drop it.
- apps/web/src/features/versions/index.tsx:134 [P2] label-in-name: visible "with" is not in aria-label "Compare to version" → drop the aria-label (the wrapping label names the select) or use "with version".
- apps/web/src/features/report/index.tsx:98 [P2] label-in-name: aria-label "New score for X" overrides visible "New score (0 to 10)" → remove the aria-label; the wrapping label names the input.
- apps/web/src/app/app.css:25 [P2] focus states: `outline: none` on `.content`, the focus target after a route change, with no replacement → `.content:focus:not(:focus-visible) { outline: none; }`.
- apps/web/src/features/profile/ImportTab.tsx:162 [P2] async updates: `aria-live` on a counter that changes every keystroke → `aria-live="off"`; announce only the over-limit message.

## Forms

- apps/web/src/features/stages/Plan.tsx:98 [P1] warn before navigation with unsaved changes: Editor keeps edits in local state; route change or reload discards them → router blocker and `beforeunload` while dirty.
- apps/web/src/features/stages/Prototype.tsx:67 [P1] warn before navigation with unsaved changes: same editor pattern → same fix.
- apps/web/src/features/settings/index.tsx:24 [P1] warn before navigation with unsaved changes: tier, limit and search drafts (search key included) are lost on navigation → same fix.
- apps/web/src/features/chat/ChatPanel.tsx:318 [P2] inputs need a meaningful `name` and `autocomplete`: textarea has neither → `name="message" autoComplete="off"`.
- apps/web/src/features/chat/ChatPanel.tsx:323 [P2] placeholders end with … and show an example: "Message" → e.g. "Ask about this idea…".
- apps/web/src/features/profile/ImportTab.tsx:161 [P2] placeholders: example given but no trailing … → "Paste a CV, bio or notes…".
- apps/web/src/features/settings/ProviderDialog.tsx:205 [P2] placeholders: "model id", "input price", "output price" show no example and no … → e.g. "gpt-4o…" for the id.
- apps/web/src/features/profile/ImportTab.tsx:29 [P2] checkbox hit target: aria-label only, no `<label>`; clicking the fact text does nothing → wrap the fact text in a `<label>` with the checkbox.
- apps/web/src/features/profile/ImportTab.tsx:157 [P2] inputs need a meaningful `name` and `autocomplete`: "Source label" input → `name="source" autoComplete="off"`.
- apps/web/src/features/settings/ProviderDialog.tsx:142 [P2] errors: summary list at top of dialog; focus is not moved to the first error on submit → move focus to the error list (`tabIndex={-1}`) or to the first invalid field.
- apps/web/src/features/settings/index.tsx:113 [P2] errors: validation list above Save; focus stays on Save after submit → move focus to the error list on submit.

## Interaction

- apps/web/src/features/stages/Plan.tsx:262 [P1] destructive actions need confirm or undo: Regenerate overwrites the saved plan and any edits at once → confirm dialog stating that edits will be replaced (pattern: settings/Providers.tsx:120).
- apps/web/src/features/stages/Prototype.tsx:205 [P1] destructive actions need confirm or undo: Regenerate overwrites the saved prototype and edits → same confirm.
- apps/web/src/features/profile/Documents.tsx:77 [P1] destructive actions need confirm or undo: Delete document runs immediately → confirm dialog (pattern: settings/Providers.tsx:120).
- apps/web/src/features/profile/ImportTab.tsx:47 [P1] destructive actions need confirm or undo: Remove pending fact runs immediately → undo window or confirm.
- apps/web/src/features/profile/ImportTab.tsx:239 [P1] destructive actions need confirm or undo: Remove confirmed fact runs immediately; confirmed facts feed agents → confirm dialog.
- apps/web/src/features/report/index.tsx:137 [P2] URL reflects state: report section tab is `useState`, not a query param → `?tab=` via `useSearchParams`.
- apps/web/src/features/profile/index.tsx:66 [P2] URL reflects state: market and funding are `useState` (the idea is already in the URL) → `?market=&funding=`.
- apps/web/src/features/versions/index.tsx:96 [P2] URL reflects state: compare from/to selection is not in the URL → `?from=&to=`.
- packages/ui/src/components.css:12 [P2] hover states: `.mye-chip` has none → add a hover border/background (not disabled).
- packages/ui/src/components.css:25 [P2] hover states: `.mye-tab` has none → add a hover background on unselected tabs.
- apps/web/src/app/app.css:6 [P2] hover states: links (`a`, including `Link` in desk and report) have none → `a:hover { text-decoration: underline; }`.
- apps/web/src/features/chat/chat.css:11 [P2] hover states: `.chat-mode` buttons have none → add hover background.
- apps/web/src/features/desk/desk.css:12 [P2] hover states: `.desk-persona-toggle` has none → add hover background.
- packages/ui/src/components.css:2 [P2] touch: `.mye-btn` lacks `touch-action: manipulation` and `-webkit-tap-highlight-color` (same gap on `.nav-link`, app.css:19) → add both.
- packages/ui/src/components.css:64 [P2] overscroll: `.mye-dialog` (overflow auto) lacks `overscroll-behavior: contain` → add it.
- apps/web/src/features/settings/settings.css:22 [P2] overscroll: `.dialog-scroll` (ProviderDialog form) lacks `overscroll-behavior: contain` → add it.
- apps/web/src/features/workspace/index.tsx:92 [P2] autoFocus: focus moves into the new-idea textarea on mount, also on phones, which opens the keyboard → focus only when `matchMedia("(pointer: fine)")` matches.
- apps/web/src/app/Shell.tsx:58 [P2] disabled controls: the reason ("Select an idea first") is only in `title` on a disabled button, which keyboard users cannot reach → use `aria-disabled` on a focusable button, or show the text.

## Layout & responsive

- apps/web/src/app/app.css:45 [P1] layout at 400px: mobile chat dock is fixed at hard-coded `top: 49px` (also `calc(100vh - 53px)` at :42), but the topbar is `flex-wrap` (:33) and can be taller, so the dock may cover topbar controls → place the dock in grid flow below the topbar, or set the offset from a measured CSS variable. Check in a browser at 400px.
- packages/ui/src/components.css:68 [P2] safe areas: fixed `.mye-toasts` bottom has no `env(safe-area-inset-bottom)` → add it to the bottom offset.
- apps/web/src/features/settings/Tiers.tsx:15 [P2] dark theming: native `<select>`s (also :24) sit outside `.field`, so they have no explicit background or color → wrap them in `.field` or set `background-color` and `color` from tokens.

## Typography & content

- apps/web/src/app/app.css:4 [P2] `text-wrap: balance` missing on h1 to h3 → add `text-wrap: balance`.
- apps/web/src/app/Shell.tsx:98 [P2] brand name not protected from auto-translation → `translate="no"` on the brand span.
- apps/web/src/features/report/parts.tsx:44 [P2] code tokens (graph node ids) not protected from auto-translation → `translate="no"` on `<code>`.
- apps/web/src/features/settings/Providers.tsx:33 [P2] `…`: three dots in `", ..."` → `", …"`.
- apps/web/src/features/report/index.tsx:101 [P2] `…`: "Computing preview..." → "Computing preview…".
- apps/web/src/features/report/index.tsx:273 [P2] `…`: "Preview: computing..." → "Preview: computing…".
- packages/ui/src/components/Spinner.tsx:1 [P2] loading states end with …: default label "Loading" (per-screen labels like "Loading chat" share it) → "Loading…".
- apps/web/src/features/settings/Providers.tsx:20 [P2] loading states end with …: "Testing connection, this can take up to 20 seconds." → "Testing connection…", with the time note on its own line.
- apps/web/src/features/stages/common.tsx:229 [P2] loading states end with …: GENERATING ends with "." not "…" → "Generating with the deep model tier…", time note separate.
- apps/web/src/features/report/parts.tsx:93 [P2] dates: hard-coded format `retrievedAt.slice(0, 10)` → `Intl.DateTimeFormat`.
- apps/web/src/features/versions/index.tsx:120 [P2] dates: hard-coded format `createdAt.slice(0, 10)` → `Intl.DateTimeFormat`.
- apps/web/src/features/profile/Documents.tsx:17 [P2] locale: hard-coded `"en-US"` in date formatting → use the user's locale (`navigator.languages`).
- apps/web/src/features/profile/ImportTab.tsx:163 [P2] locale: hard-coded `"en-US"` in character counts → `Intl.NumberFormat` with the user's locale.
- apps/web/src/features/profile/ContextTab.tsx:64 [P2] numbers and currency: derived money value printed as `String(v)`, labelled PLN → `Intl.NumberFormat` with `currency`.
- apps/web/src/features/stages/Launch.tsx:58 [P2] numbers: `{f.bytes} bytes` is unformatted → `Intl.NumberFormat`.
- apps/web/src/features/stages/common.tsx:62 [P2] error copy lacks a next step: "Not possible right now: …" → add what to do (e.g. resolve the conflict, then retry).
- apps/web/src/features/report/index.tsx:104 [P2] specific button labels: "Save" for a score edit → "Save score".
- apps/web/src/features/workspace/index.tsx:57 [P2] Title Case for buttons: "New idea" → "New Idea". Same pattern: "Save plan", "Add phase" and others.
- apps/web/src/features/workspace/index.tsx:194 [P2] Title Case for buttons: "Start due diligence" → "Start Due Diligence".
- apps/web/src/features/qa/index.tsx:121 [P2] Title Case for buttons: "Submit answer" → "Submit Answer".
- apps/web/src/features/settings/Providers.tsx:101 [P2] Title Case for buttons: "Add provider" → "Add Provider".

## Motion

No findings. Checked: no `transition: all`; animations are transform or opacity only (components.css:48-54, chat.css:38); reduced-motion covers the spinner, badge pulse and agent cursor (components.css:76, chat.css:41); the agent's autoplay cursor run has a Stop control (ChatPanel.tsx:54).

## Performance

- apps/web/src/features/profile/GraphTab.tsx:126 [P2] large lists: the full node table (and the edge table at :153) renders unbounded; only the SVG is capped → virtualize or paginate both tables.
- apps/web/src/features/chat/ChatPanel.tsx:81 [P2] controlled input: composer text lives in the whole ChatPanel, so the transcript, steps and cards re-render on each keystroke → move the composer into its own component.

Not checked: preconnect, font preload and font-display (index.html and font loading are outside the listed scope). No layout reads during render were found in scope.

## Top 15

1. apps/web/src/features/profile/Documents.tsx:77 [P1] Delete document runs immediately, no confirm or undo.
2. apps/web/src/features/profile/ImportTab.tsx:239 [P1] Remove confirmed fact runs immediately.
3. apps/web/src/features/profile/ImportTab.tsx:47 [P1] Remove pending fact runs immediately.
4. apps/web/src/features/stages/Plan.tsx:262 [P1] Regenerate overwrites the saved plan and its edits.
5. apps/web/src/features/stages/Prototype.tsx:205 [P1] Regenerate overwrites the saved prototype and its edits.
6. apps/web/src/features/stages/Plan.tsx:98 [P1] Unsaved plan edits are lost on navigation.
7. apps/web/src/features/stages/Prototype.tsx:67 [P1] Unsaved prototype edits are lost on navigation.
8. apps/web/src/features/settings/index.tsx:24 [P1] Unsaved settings drafts, including the search key, are lost on navigation.
9. apps/web/src/app/Shell.tsx:118 [P1] Theme button: visible label is not in its accessible name (voice control fails).
10. apps/web/src/app/app.css:45 [P1] Mobile chat dock uses a hard-coded top offset that can overlap the wrapped topbar.
11. packages/ui/src/components/Toast.tsx:43 [P2] Error toasts disappear after 5 s.
12. apps/web/src/features/chat/ChatPanel.tsx:289 [P2] Streamed model text is announced word by word.
13. packages/ui/src/components/Card.tsx:17 [P2] Card hard-codes h3, so page headings skip a level.
14. packages/ui/src/components/Tabs.tsx:80 [P2] Tabs reference panel ids that are not rendered.
15. apps/web/src/features/profile/ImportTab.tsx:162 [P2] Character counter is announced on every keystroke.

## Counts

| Section              | P0    | P1     | P2     | Total  |
| -------------------- | ----- | ------ | ------ | ------ |
| Accessibility        | 0     | 1      | 11     | 12     |
| Forms                | 0     | 3      | 8      | 11     |
| Interaction          | 0     | 5      | 13     | 18     |
| Layout & responsive  | 0     | 1      | 2      | 3      |
| Typography & content | 0     | 0      | 21     | 21     |
| Motion               | 0     | 0      | 0      | 0      |
| Performance          | 0     | 0      | 2      | 2      |
| **Total**            | **0** | **10** | **57** | **67** |
