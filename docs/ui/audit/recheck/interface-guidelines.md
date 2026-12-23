# Web Interface Guidelines re-check: apps/web and packages/ui

Read-only re-run of the Phase 6 audit against the current code root
`the repository root`.
Rules: web-design-guidelines skill, bundled snapshot `references/command.md`.
Original audit: 0 P0, 10 P1, 57 P2.

Method: the original line numbers had moved, so each finding was re-located by its
pattern and the cited lines were read. Mechanical sweeps covered icon-only buttons,
click handlers on non-interactive elements, `img` without alt, `transition: all`,
`outline` removal, `onPaste`, zoom blocks, `autoFocus`, reduced motion and `tabular-nums`.
Limits: no browser run, so the 400px dock check still needs a browser. Not every
file was re-read in full. The responsive gate (`apps/web/e2e/responsive.spec.ts`)
covers overflow, one h1, accessible names, 24px targets and axe, so those are not re-reported.

## 1. Original P1s

| # | Original location | Status | Evidence (current code) |
|---|---|---|---|
| 1 | profile/Documents.tsx:77 delete runs immediately | CLOSED | Documents.tsx:124 sets `setDeleting`; ConfirmDialog at Documents.tsx:154-158 |
| 2 | profile/ImportTab.tsx:239 remove confirmed fact | CLOSED | Moved to profile/FactsTab.tsx:122 (Remove sets `setRemoving`); ConfirmDialog at FactsTab.tsx:205-212 |
| 3 | profile/ImportTab.tsx:47 remove pending fact | CLOSED | Same as #2 (FactsTab.tsx:122, :205) |
| 4 | stages/Plan.tsx:262 Regenerate overwrites | CLOSED | Plan.tsx:278-279 opens `setConfirmRegen`; ConfirmDialog Plan.tsx:318-326 |
| 5 | stages/Prototype.tsx:205 Regenerate overwrites | CLOSED | Prototype.tsx:207-208 opens confirm; ConfirmDialog Prototype.tsx:247 |
| 6 | stages/Plan.tsx:98 unsaved edits lost on navigation | OPEN | Editor at Plan.tsx:108 keeps edits in local state. No `beforeunload` and no router blocker in stages/. `useEditGuard` (stages/common.tsx ~140-180) only checks version staleness, not navigation |
| 7 | stages/Prototype.tsx:67 unsaved edits lost on navigation | OPEN | Editor at Prototype.tsx:63, same gap as #6 |
| 8 | settings/index.tsx:24 drafts lost on navigation | CLOSED | `useLeaveGuard` at settings/index.tsx:204; `beforeunload` at :223; in-app leave ConfirmDialog at :231 |
| 9 | app/Shell.tsx:118 theme label not in accessible name | CLOSED | Shell.tsx:234 `Menu label="Theme: <Light|Dark|System>"`; Menu.tsx:127 renders the visible label, and with no `aria-label` (Menu.tsx:120 applies only for icon-only) the name contains the visible text |
| 10 | app.css:45 mobile dock hard-coded top offset | CLOSED (code) | Hard-coded 49px / calc offset is gone. `.shell-chat` is `position: fixed; top: 0; bottom: 0` (app.css:58), dock variant at app.css:60-61. Phone sheet has its own "Close chat" button (ChatPanel.tsx:334). Still confirm at 400px in a browser |

Open P1s: 2 of 10 (#6, #7). Both are the same missing navigation guard in the stage editors.

## 2. Original P2s still open

Count: 39 open of 57. 18 closed.

| Section | Open | Closed | Closed items |
|---|---|---|---|
| Accessibility | 7 of 11 | 4 | workspace live region, report h4, versions "with" select, `.content` outline |
| Forms | 7 of 8 | 1 | ImportTab checkbox hit target |
| Interaction | 4 of 13 | 9 | report/profile/versions URL state, chip/tab/chat-mode/desk hover, autoFocus, disabled-reason title |
| Layout | 1 of 2 | 1 | native select dark background (Controls.tsx:31 uses `mye-input`) |
| Typography | 18 of 21 | 3 | "Computing preview...", versions date slice, Launch bytes (Intl) |
| Motion | 0 of 0 | 0 | none |
| Performance | 2 of 2 | 0 | none |

Notes on closed items: the "versions with" select, the `.content` outline and the disabled-reason title no longer appear in the code. The changed-but-open items are listed under their new locations.

### Top 10 open P2s by impact

1. `features/report/ScoreEditor.tsx:93` label-in-name: `aria-label="New score for X"` overrides visible "New score (0 to 10)". Fix: remove the `aria-label`.
2. `features/chat/ChatPanel.tsx:369` `role="log" aria-live="polite"` wraps streamed model text, so every delta is announced. Fix: `aria-live="off"` on the log and announce a summary.
3. `features/profile/ImportTab.tsx:60` `aria-live="polite"` on a counter that changes every keystroke. Fix: `aria-live="off"`, announce only the over-limit message.
4. `features/settings/ProviderDialog.tsx:144` and `features/settings/index.tsx:127` error lists (`role="alert"`) get no focus on submit. Fix: focus the list (`tabIndex={-1}`) or the first invalid field.
5. `packages/ui/src/components/Toast.tsx:44` error toasts auto-dismiss after 5 s (`item.durationMs ?? 5000` for every tone). Fix: default to 0 for `crit`.
6. `features/report/parts.tsx:30` and `features/report/sections.tsx:19` label-in-name: visible "[source N]" is not in "Open source N". Fix: start the label with the visible text.
7. `packages/ui/src/components/Card.tsx:19` hard-coded `<h3>` skips a level under the page `<h1>`. Fix: add a heading-level prop.
8. `features/profile/GraphTab.tsx:233` and `:240` node and edge tables render unbounded. Fix: virtualize or paginate.
9. `features/chat/ChatPanel.tsx:101` composer draft state lives in ChatPanel, so the transcript re-renders per keystroke. Fix: move the composer into its own component.
10. `packages/ui/src/components.css:12` `.mye-btn` has no `touch-action: manipulation` or `-webkit-tap-highlight-color`. Fix: add both.

The rest of the open list, by location:
- Accessibility: `packages/ui/src/components/Tabs.tsx:80` (aria-controls on unrendered panels).
- Forms: `features/chat/ChatPanel.tsx:428-434` (textarea has no `name` or `autocomplete`; placeholder "Message"), `features/profile/ImportTab.tsx:55` (no name/autocomplete), `:66` (placeholder not ending in "…"), `features/settings/ProviderDialog.tsx:198-200` (placeholders without example or "…"), `features/settings/index.tsx:127` (see #4).
- Interaction: `app.css:7` (no `a:hover`), `packages/ui/src/components.css:219` (`.mye-dialog-box` has no `overscroll-behavior: contain`; no `overscroll-behavior` anywhere in src), settings dialog overscroll (the `.dialog-scroll` class is not in the current code, so this is covered by the same rule).
- Layout: `packages/ui/src/components.css:260` (`.mye-toasts` has no `env(safe-area-inset-bottom)`).
- Typography: `apps/web/src/app/app.css:4` (no `text-wrap: balance` on global h1 to h3; only `.mye-page-title` has it at components.css:203), `features/settings/Providers.tsx:35` (", ..."), `features/report/ScoreEditor.tsx:63` ("Preview: computing..."), `packages/ui/src/components/Spinner.tsx:1` (default "Loading"; labels such as "Loading chat" at Shell.tsx:284 also lack "…"), `features/settings/Providers.tsx:31` ("this can take up to 20 seconds."), `features/stages/common.tsx:309` (GENERATING ends with "."), `features/report/parts.tsx:93` (`slice(0, 10)` date), `features/profile/Documents.tsx:18` and `ImportTab.tsx:61` (hard-coded "en-US"), also `features/desk/format.ts:4`, `features/profile/ContextTab.tsx:64` (`String(v)` for PLN-labelled value), `features/stages/common.tsx:64` ("Not possible right now: …" with no next step), `features/report/ScoreEditor.tsx:78` (button "Save"), `features/workspace/index.tsx:120,139,161` ("New idea"), `:169` ("Start due diligence"), `features/qa/index.tsx:128` ("Submit answer"), `features/settings/Providers.tsx:136` ("Add provider"), `features/stages/Plan.tsx:166` ("Add phase"), `:228` ("Save plan"), `apps/web/src/app/Shell.tsx:213` (brand, no `translate="no"`), `features/report/parts.tsx:44` (`<code>` with no `translate="no"`).

## 3. New issues

P0: none found.
P1: none found in the code reviewed.
P2:
- `packages/ui/src/components.css:9` `.mye-frame-main:focus-visible { outline: none; }` removes the focus indicator with no replacement. Fix: `outline: 2px solid var(--focus); outline-offset: -2px;`.
- `apps/web/src/app/app.css:6` `h1:focus { outline: none; }` (route-change focus target). Fix: `h1:focus:not(:focus-visible) { outline: none; }`.
- `apps/web/src/features/workspace/index.tsx:144` `<div className="ws-table" onClick={onRowClick}>` is a click handler on a non-interactive element. A keyboard path exists through `button[data-open]`. Fix: put the click on the table row, or drop the wrapper and keep the button as the only target.

## Counts

| | P0 | P1 | P2 |
|---|---|---|---|
| Original, still open | 0 | 2 (of 10) | 39 (of 57) |
| New | 0 | 0 | 3 |
