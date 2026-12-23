# Client state, effects and data fetching audit (apps/web)

Scope: `apps/web/src/state/*`, `api/client.ts`, `app/*`, non-test `features/**/*.tsx`, plus `packages/events/src/subscribe.ts` and `packages/ui/src/components/Tabs.tsx` where they affect behaviour. Read-only review. Rules applied: `.agents/skills/vercel-react-best-practices` client and re-render rules (Next.js and server rules skipped; this is a client SPA).

## Architecture summary

- Fetching: `api/client.ts` is a typed fetch client, one function per endpoint, with `AbortSignal` support on most calls. Screens read through `useQuery(key, fetcher)` (`state/useQuery.ts`), a module-level Map cache read via `useSyncExternalStore`.
- Caching: no TTL and no revalidation on focus, visibility or reconnect. An entry is served as-is until `invalidate` or `invalidatePrefix` marks it stale. Stale entries refetch when subscribed or on next mount. Same key shares one fetch (dedupe works; e.g. `stages:<id>:state`, `personas`, `settings`).
- Invalidation: about 50 explicit call sites across feature files after mutations. Each screen invalidates what it knows about. Nothing is keyed by domain (idea, report, stage), so the sets drift apart.
- Streams: run and chat-turn SSE through `useRun` (`state/runStore.ts`) and `@mye/events` `subscribeRun` (seq reorder, Last-Event-ID reconnect). The reducer is pure and bounded. The stream is aborted on unmount and replayed from the start on remount.
- Survives navigation: the Shell, the chat dock (and a running turn) and the cursor. Page-level component state does not survive.
- Survives refresh: idea id (path), run id (`?run=`), theme and last idea (localStorage), all server data. Lost on refresh: chat session pointer and active turn, chat mode and persona picks, every unsaved draft, tab selections, profile market and funding, versions compare pair.
- Visible failure mode: run completion and most invalidation only happen while the screen that started them is mounted. Leaving mid-run leaves cached screens showing pre-run data until a reload.

## Findings

Format: `path:line  [P0|P1|P2]  rule  →  fix`

### P0

- `apps/web/src/features/desk/index.tsx:77-84` [P0] rerender-move-effect-to-event, async (state lives past its owner) → Run completion invalidates `report:`, `idea:`, `ideas`, `stages:`, `runs:`, `questions:` only from Desk's effect, and only while Desk is mounted. `useRun` aborts the stream on unmount (`runStore.ts`, `return () => ctl.abort()`). If the user leaves a run mid-flight, the run finishes server-side but the cached Report, Versions, Workspace and stage screens keep pre-run data until reload. Fix: subscribe to terminal run events at app level (Shell or a run registry, not a page) and call one `afterRunTerminal(ideaId)` helper that invalidates the whole idea domain.
- `apps/web/src/features/report/index.tsx:164-170` [P0] state/cache invalidation (incomplete key set) → Approve → Prototype calls `setStage` and invalidates only `idea:` and `ideas`. It does not invalidate `stages:<id>:state`, which `StageBar`, `useStageReached` and `ArtifactBasis` read. After approval, a previously opened Prototype/Plan/Launch screen keeps the old stage cached (`dd`): the stage badge is wrong, Generate stays disabled ("opens once the idea reaches Prototype") and Move offers the wrong step until reload. Fix: call `refreshStage(ideaId)` (or the shared helper from P0-1) after any stage change.

### P1

- `apps/web/src/features/workspace/index.tsx:121-123` [P1] cache invalidation → Starting a run invalidates `ideas` only, not `runs:<id>`. The Desk without `?run=` (Desk nav link) takes the newest entry from the cached `runs:<id>` list, so it can show an older run or none. Fix: invalidate `runs:<id>` (or the idea domain) after `runs.start`.
- `apps/web/src/features/desk/index.tsx:79-83` and `apps/web/src/features/qa/index.tsx:72-77` [P1] cache invalidation (artefact state) → When a report changes (run version, QA accept), neither invalidates `stages:<id>:*`. The "a newer report exists, regenerate" warnings from `ArtifactBasis` (`stages/common.tsx:151`) stay stale. Fix: include `stages:<id>:` in the report-change helper.
- `apps/web/src/state/useQuery.ts:47-50` with `apps/web/src/features/profile/Documents.tsx:97-101` [P1] race → The 1.5 s poll calls `refetch`, and `run()` aborts the in-flight request for that key first. If the list call takes longer than 1.5 s, every request is aborted before it completes and the document list never updates (on a slow or loaded server). Fix: make plain `refetch` join the in-flight request (dedupe) instead of aborting; abort only when arguments change. Or skip the tick while `fetching`.
- `apps/web/src/features/chat/ChatPanel.tsx:76-77` and `:88` [P1] state location (should be URL or storage) → The session pointer (`sessions`), the active turn (`turn`) and the mode state live only in component state. After a refresh the panel shows "New session", the running turn is orphaned in the UI (the server keeps running it) and the saved conversation is not reopened. Fix: keep `sessionId` per idea in `?session=` or a per-idea localStorage key, and on load pick the newest session from `chat:sessions:<id>`. Keep the active turn id in the same place so the stream can be re-attached.
- `apps/web/src/features/report/index.tsx:314` (and `apps/web/src/features/stages/Prototype.tsx:161-163`, `stages/Plan.tsx:220-222`) [P1] key on route param (state not reset when ideaId changes) → `ReportView` (drafts, tab, approve state) and the stage `Body` (`editing` and its `Editor` state) are not keyed by `ideaId`. A move from `/ideas/A/report` to `/ideas/B/report` with B cached (no loading state) keeps A's unsaved score draft, and `DimensionCard` submits it as a patch for B. The Prototype/Plan editor can save A's text into B. Fix: `key={ideaId}` on the view element.
- `apps/web/src/features/profile/ImportTab.tsx:57-58,161` with `apps/web/src/features/profile/index.tsx:97` and `packages/ui/src/components/Tabs.tsx` (renders only the active panel) [P1] state lost on unmount → The pasted text and source label of the import form live in `ImportTab`, which unmounts when the user switches tab. Pasted text is lost. Fix: lift the draft into a small store (sessionStorage, bounded to 50 000 chars), or keep inactive panels mounted with `hidden`.
- `apps/web/src/features/stages/Prototype.tsx:67-74` and `apps/web/src/features/stages/Plan.tsx:98-107` [P1] lost update → The editor copies the spec or plan once (`useState(spec.summary)` etc.). If the artefact changes while editing (regenerate in another tab, or a stage-run refresh), Save writes the snapshot back and nothing warns. The client sends no base version check. Server-side version checking was not verified here. Fix: compare `version` before save, show a "changed on the server" banner, or disable Regenerate while editing.
- `apps/web/src/state/useQuery.ts` (whole file) [P1] stale data policy → No retry for GET, no refetch on focus, visibility or reconnect, no staleness window. Combined with P0-1 this produces most "not updating" reports. Fix: add `updatedAt` to the snapshot. Revalidate mounted keys on `visibilitychange` and `online` when older than a staleTime (about 30 s). Retry idempotent GETs once or twice with backoff, not on 4xx. Details under the recommended model.
- `apps/web/src/features/chat/ChatPanel.tsx:123-173` [P1] rerender-move-effect-to-event (complexity) → Six effects with three `eslint-disable` lines coordinate the session, turn, cursor and scope state machine. Each one reacts to a state change instead of an event. Fix: move transitions into a reducer (`idle | sending | streaming | settled`) and into event handlers. Trigger the navigator start from the run-done event. Keep the cursor hook as is.

### P2

- `apps/web/src/features/desk/index.tsx:24-31` [P2] state (stale flag) → `cancelling` is set true and never reset on success. The button stays loading until the run leaves `running`, and the next cancel is blocked. Fix: reset on success, or keep it until the phase changes.
- `apps/web/src/features/desk/index.tsx:92-96` [P2] rerender-dependencies → The `groups` memo depends on `extras.length` with `eslint-disable`, not on `extras`. Fix: build `extras` inside the memo from `cards` and `list` ids.
- `apps/web/src/features/desk/index.tsx:118-134` and `apps/web/src/features/desk/PersonaCardView.tsx:19-32` [P2] rerender-memo, advanced-event-handler-refs → Each `text.delta` re-renders every persona card: `PersonaCardView` is not memoised and `onToggle` is a new closure per render. The reducer already keeps other personas' object references stable, so `React.memo` plus a stable `onToggle(id)` pays off.
- `apps/web/src/features/chat/ChatPanel.tsx:148-151` with `apps/web/src/features/chat/cursor/useAgentCursor.tsx:100` [P2] rerender-dependencies → `useAgentCursor` returns a new object each render, so the effect depends on an always-changing value and runs every render (guarded by a ref). Fix: `useMemo` the returned object, or depend on `cursor.start` only.
- `apps/web/src/features/report/index.tsx:59,67,111-118` [P2] stale flag → The "Report changed, reload" flag is never cleared when the report reloads, and the draft stays against the old base version. Fix: key `DimensionCard` by `report.version` so local flags reset.
- `apps/web/src/features/settings/index.tsx:37-45,98-99` [P2] rerender-derived-state-no-effect → Drafts are reset by effects keyed on JSON strings, and a `resetPending` token can linger when the refetched value is unchanged. Fix: key the `Sections` form by `view` version and reset drafts on remount.
- `apps/web/src/app/Shell.tsx:28-39` [P2] side effect in render → `useRememberedIdea` writes localStorage during render. Move it into an effect keyed on `current`.
- `apps/web/src/api/client.ts:197-225` [P2] data fetching (no timeout, no cancel) → Generation calls (`generatePrototype`, `generatePlan`, `download`) take no `signal` and have no timeout, though the UI says generation can take a minute and offers no cancel. Fix: optional `signal` and a per-call timeout on those calls; retry GETs (see P1 policy).
- `apps/web/src/features/report/index.tsx:136-137`, `apps/web/src/features/versions/index.tsx:96-98`, `apps/web/src/features/profile/index.tsx:66`, `apps/web/src/features/workspace/index.tsx:93`, `apps/web/src/features/qa/index.tsx:51`, `apps/web/src/features/desk/index.tsx:85`, `apps/web/src/features/profile/GraphTab.tsx:44` [P2] URL state → Report tab, versions compare pair, profile market and funding, new-idea draft, Q&A answer draft, expanded persona and graph selection are all local. Move tab, compare pair, market, funding, expanded persona and graph node into search params. Keep drafts in sessionStorage.
- `apps/web/src/features/profile/Documents.tsx:105-123` [P2] rerender-derived-state-no-effect → "New facts may be ready" is detected by diffing consecutive results in an effect. Move this into the fetch success path (in the `DocumentsSection` fetcher wrapper or the store's onSuccess).
- `apps/web/src/features/profile/ImportTab.tsx:74-78` [P2] rerender-derived-state-no-effect → The selection is pruned in an effect. Derive it at render (`selected` intersected with the pending ids).
- `apps/web/src/state/useQuery.ts:101-104` (`getSnapshot` calls `entry()`) [P2] side effect in render → `getSnapshot` creates and can evict cache entries during render. Keep the read path pure; create entries in `subscribe` or the effect.
- `apps/web/src/state/useQuery.ts:86-91` (`dropQuery` with subscribers) [P2] stuck loading → Aborting an in-flight fetch with subscribers still mounted leaves `fetching: true` with an aborted controller. The subscriber shows a spinner until remount. Fix: after abort, re-run for live subscribers or clear `fetching`.
- `apps/web/src/features/workspace/index.tsx:34-50` [P2] async waterfall → Clicking an idea waits for an uncached `runs.list` before navigating, and disables every idea button meanwhile. Fix: navigate immediately to the report and let the Desk resolve, or read the cached `runs:<id>` key.
- `apps/web/src/app/Shell.tsx:14`, `apps/web/src/app/theme.ts:4` [P2] client-localstorage-schema → Keys are unversioned (`mye.lastIdea`, `mye.theme`). Fine today; version the prefix before any value shape changes.

Counts: P0 2, P1 9, P2 16.

Verified as correct (no finding): `useQuery` handles StrictMode double-subscribe (the effect re-runs the aborted fetch); `Report` `useEngine` cancels stale previews with a `live` flag; `ChatPanel` `loadSession` guards races with a sequence number; `useAction` has a double-submit guard; `Desk` run state is rebuilt from `?run=` on refresh; there is no `dangerouslySetInnerHTML`, and report links are restricted to http(s) (`report/parts.tsx`).

## Recommended state model

URL state (shareable, survives refresh):

- Idea: path (`/ideas/:ideaId/...`), already.
- Run: `?run=` on the Desk, already. Keep it as the only run pointer.
- Chat session: `?session=` on any route, or a per-idea localStorage key. Not the turn.
- Report tab: `?tab=`. Versions compare: `?from=&to=`. Profile: `?tab=&ideaId=&market=&funding=`. Desk expanded persona: `?persona=`. Graph node: `?node=`.

Storage (non-secret, bounded):

- localStorage: theme, last idea, chat session per idea. Versioned keys.
- sessionStorage: drafts that should survive refresh (new-idea text, import text, Q&A answer). Never API keys; the settings key field stays in memory only.

Server cache (`useQuery`), keyed by domain prefix, with one invalidation helper per event:

- `ideas`, `idea:<id>`, `stages:<id>:*`, `report:<id>:*`, `runs:<id>`, `questions:<id>`, `chat:sessions:<id>`, `profile:*`, `settings`, `personas`.
- Run terminal (any page, app-level): `ideas`, `idea:<id>`, `report:<id>:*`, `stages:<id>:*`, `runs:<id>`, `questions:<id>`.
- Report write (patch, QA accept, approve, manual score): `report:<id>:*`, `idea:<id>`, `ideas`, `stages:<id>:*`.
- Stage change or stage artefact save/generate: `stages:<id>:*`, `idea:<id>`, `ideas`.
- Run started: `ideas`, `runs:<id>`.
- Settings write: `settings`. Profile write: `profile:*`.
  Put these helpers in `src/state/invalidate.ts`. Features import from there, not from another feature's module (`stages/common` is currently the shared helper home).

Local UI state (stays in components): dialogs, focus, cursor and navigator plan, expanded or collapsed sections, transient errors and busy flags. Editor drafts stay local but get a dirty-state guard and a version check before save.

Is `useQuery` enough? Mostly yes; the current hook is about 150 lines and already dedupes, supports stale-while-revalidate and aborts. Add, in this order, without a new library:

1. Dedupe on plain `refetch` (join the in-flight request, do not abort it). Fixes the poll race.
2. Central invalidation helpers (above) and an app-level run subscriber. Fixes P0-1, P0-2 and the P1 invalidation gaps.
3. `updatedAt` plus a staleTime, and revalidate-on-focus and on `online` for mounted keys.
4. Retry for idempotent GETs (one or two attempts, not for 4xx).
5. `mutate(fn, invalidate)` helper that returns the same `Problem` shape as `useAction` and runs the invalidation in one place.
6. `signal` and timeout on generation and download calls.
   A library such as TanStack Query would cover items 1 to 4 but adds a runtime dependency and devtools to a lean local app (CLAUDE.md rule 7). Not clearly justified at this size. If it is adopted later, record it in an ADR.

## Top 10 (ranked)

1. [P0] `features/desk/index.tsx:77-84`: run-end invalidation runs only while Desk is mounted; leaving mid-run leaves cached screens stale. Move to an app-level terminal-event handler.
2. [P0] `features/report/index.tsx:168-170`: Approve does not invalidate `stages:<id>:*`; Prototype/Plan show the old stage and gate until reload.
3. [P1] `state/useQuery.ts:47-50` + `features/profile/Documents.tsx:97-101`: 1.5 s poll aborts its own in-flight request; slow list never completes. Dedupe instead.
4. [P1] `features/workspace/index.tsx:121-123`: starting a run does not invalidate `runs:<id>`; the Desk link shows a stale newest run.
5. [P1] `features/desk/index.tsx:79-83` + `features/qa/index.tsx:72-77`: report changes do not invalidate stage artefact state; "newer report exists" warnings stay stale.
6. [P1] `features/chat/ChatPanel.tsx:76-77,88`: session pointer and active turn are not persisted; a refresh orphans the conversation and the running turn.
7. [P1] `features/report/index.tsx:314`, `stages/Prototype.tsx:161`, `stages/Plan.tsx:220`: per-idea local state not keyed by idea; drafts and saves can cross to another idea.
8. [P1] `features/profile/ImportTab.tsx:57` + `profile/index.tsx:97` (Tabs unmounts inactive panels): pasted import text is lost on tab switch.
9. [P1] `features/stages/Prototype.tsx:67-74`, `stages/Plan.tsx:98-107`: editors save a snapshot with no version check or refresh; a concurrent regenerate is silently overwritten.
10. [P1] `state/useQuery.ts` (no focus, reconnect or retry policy, no staleTime): add `updatedAt`, revalidate on focus and online, retry GETs.
