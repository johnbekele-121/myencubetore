# React state and effects re-audit (apps/web)

Code root: `the repository root` (HEAD `4392a41`).
Original audit: `docs/ui/audit/react-state.md` in the same worktree (2 P0, 9 P1, 15 P2 bullets; its footer says 16 P2).
Read-only. Rules applied: `vercel-react-best-practices` client and re-render rules (rerender-move-effect-to-event, rerender-derived-state-no-effect, rerender-memo, rerender-dependencies, advanced-event-handler-refs, client-localstorage-schema). Tests were not run.

Line numbers below are from the current files. Original line refs had moved (for example `features/desk/index.tsx:77-84` is now `state/runWatcher.ts:29` and `desk/index.tsx:31-32`).

## 1. Original P0 and P1

| # | Sev | Original finding | Status | Evidence |
|---|---|---|---|---|
| P0-1 | P0 | Run-end invalidation only while Desk is mounted | **Closed** | App-level watcher mounted in Shell: `app/Shell.tsx:79` (`useRunWatcher(routeIdea)`). Terminal event calls `onRunTerminal`: `state/runWatcher.ts:29`, `:34-35`. Full domain invalidation: `state/invalidate.ts:38-45`. Desk only tracks: `features/desk/index.tsx:31-32`. Residual risks are listed in section 3 (N-P1-2). |
| P0-2 | P0 | Approve does not invalidate `stages:<id>:*` | **Closed** | `features/report/index.tsx:141-142` calls `onStageChanged(ideaId)`, which invalidates `stages:<id>:` prefix (`state/invalidate.ts:25-29`). |
| P1-1 | P1 | 1.5 s poll aborts its own in-flight list request | **Closed** | `state/useQuery.ts:103-106`: `run(key, false)` joins an in-flight fetch and only `force` aborts. Poll uses `refetch` (`profile/Documents.tsx:41-47`). |
| P1-2 | P1 | Starting a run does not invalidate `runs:<id>` | **Closed** | `features/workspace/index.tsx:214` calls `onRunStarted`, which invalidates `runs:<id>` (`state/invalidate.ts:32-35`). |
| P1-3 | P1 | Report changes (run version, QA accept) leave `stages:<id>:*` stale | **Closed** | `state/invalidate.ts:21` puts the stages prefix in `onReportWritten`. QA uses `onAnswersSaved` (`features/qa/index.tsx:72`, `invalidate.ts:48-51`). Run versions go through the watcher (`runWatcher.ts:34`). |
| P1-4 | P1 | Chat session pointer and active turn lost on refresh | **Closed** | Session pointer in `?session=` and sessionStorage: `features/chat/ChatPanel.tsx:87-91`, `:119-122`. Interrupted turn persisted and shown: `ChatPanel.tsx:93-96`, `:375-382`, `chat/persist.ts:3-4`, `:38-65`. |
| P1-5 | P1 | Per-idea local state not keyed by idea | **Closed** | `features/report/index.tsx:495` (`key={ideaId}`). `features/stages/Prototype.tsx:268`, `stages/Plan.tsx:339`. Desk keyed by run: `features/desk/index.tsx:229`. |
| P1-6 | P1 | Import text lost on tab switch | **Closed** | `features/profile/ImportTab.tsx:17-18` uses `useDraft` (sessionStorage, `state/useDraft.ts:5-47`). |
| P1-7 | P1 | Stage editors silently overwrite a concurrent change | **Closed (client side only)** | `stages/common.tsx:137-172` `useEditGuard` re-reads and blocks save; wired at `Prototype.tsx:170-174`, `:237` and `Plan.tsx:243-247`. Residual gaps are in N-P2-6. |
| P1-8 | P1 | `useQuery` has no focus, reconnect or retry policy | **Closed** | Focus, visibility and `online` revalidation: `state/useQuery.ts:189-208`. Retry on network and 5xx only: `:67-71`, `:88-97` (default 2, `:37-38`). `updatedAt` snapshot: `:14-15`. |
| P1-9 | P1 | Six effects plus 3 eslint-disable coordinate chat state machine | **Open** | `features/chat/ChatPanel.tsx` still has 8 `useEffect` and 1 `useLayoutEffect` (`:120`, `:125`, `:172`, `:182`, `:198`, `:206`, `:212`, `:299`, `:290`). Two `eslint-disable` remain (`:139`, `:224`). The user-visible part (session and turn loss) is fixed; what remains is the complexity. |

Result: P0 2 of 2 closed. P1 8 of 9 closed, 1 open (P1-9, now mostly a code-quality issue).

## 2. Original P2 bullets (15 listed, footer says 16)

| # | Finding | Status | Evidence |
|---|---|---|---|
| 1 | Desk `cancelling` stuck | Closed | `features/desk/index.tsx:72` resets in `finally`. |
| 2 | Desk `groups` memo hides `extras` dependency with eslint-disable | **Open** | `features/desk/index.tsx:44-53`, eslint-disable at `:52`. |
| 3 | Persona cards re-render on every `text.delta`; new `onToggle` closure | **Open** | No `React.memo` anywhere in `apps/web/src` (grep). `features/desk/PersonaRows.tsx:44-58` (the file is now `PersonaRows.tsx`, not `PersonaCardView.tsx`). Closure at `desk/index.tsx:180`. |
| 4 | `useAgentCursor` object changes every render, effect deps | Closed (effect) | Effect now depends on the stable `startCursor` (`ChatPanel.tsx:197-202`). The hook still returns a new object (`chat/cursor/useAgentCursor.tsx:100`), but no effect depends on it. |
| 5 | "Report changed" flag never cleared; draft vs old base | **Open** | Moved to `features/report/ScoreEditor.tsx:31`, `:39` (cleared only on next save), `:99-105` (banner stays after Reload at `:102`). |
| 6 | Settings drafts reset by JSON-keyed effects; `resetPending` token lingers | **Open** | `features/settings/index.tsx:34`, `:38-46`. |
| 7 | `useRememberedIdea` writes localStorage in render | Closed | Write moved to effect: `app/useIdeaId.ts:29-36`. |
| 8 | Generation and download calls: no `signal`, no timeout | **Open** | `api/client.ts:245` (`generatePrototype`), `:248` (`generatePlan`), `:252-255` (`download`, `doFetch` with no signal). GET calls accept signals (`:197-212`). |
| 9 | Several local states should be in the URL | **Open (partly)** | Closed: report tab (`report/index.tsx:94`), versions pair (`versions/index.tsx:108-109`), profile market and funding (`profile/index.tsx:71-75`), new-idea draft and Q&A draft (`useDraft`, `workspace/index.tsx:180`, `qa/index.tsx:51`). Still local: Desk expanded persona (`desk/index.tsx:39`), graph node (`profile/GraphTab.tsx:54`). |
| 10 | "New facts" detected by diffing in an effect | **Open** | `features/profile/Documents.tsx:49-69` (`invalidate(KEYS.facts)` at `:68`). |
| 11 | Selection pruned in an effect | **Open** (moved) | ImportTab no longer prunes. The same effect now lives in `features/profile/FactsTab.tsx:41-46`. |
| 12 | `useQuery` `getSnapshot` creates and evicts cache entries during render | **Open** | `state/useQuery.ts:237-243` calls `entry()` (`:49-63`, creates and evicts). |
| 13 | Aborted fetch leaves a spinner with live subscribers | Closed | `state/useQuery.ts:147-151`. The effect also restarts orphaned fetches (`:255`). |
| 14 | Idea click waits for uncached `runs.list` before navigating | **Open** | `features/workspace/index.tsx:71-87` (direct `api.runs.list`, bypasses `runs:<id>`). Buttons disabled while pending (`:95`). |
| 15 | Unversioned localStorage keys | **Open** | `app/theme.ts:4` (`mye.theme`), `app/useIdeaId.ts:10` (`mye.lastIdea`). Session keys are versioned (`state/useDraft.ts:5`, `features/chat/persist.ts:3-4`). |

Open P2 count from the original: **11** of the 15 listed (2, 3, 5, 6, 8, 9, 10, 11, 12, 14, 15). Closed: 4 (1, 4, 7, 13).

## 3. New issues

### P1

**N-P1-1 Score edit saves against the live report version, bypassing the 409 guard**
- Evidence: `features/report/index.tsx:91-92` (`const { report, summary } = stored`) and `:351-360` (ScoreEditor gets `report`). `ReportView` is not remounted when `rep.data` refreshes (keyed by idea only, `:495`). `features/report/ScoreEditor.tsx:42` sends `baseVersion: report.version` read at save time.
- Scenario: the user opens "Edit score" on dimension D at v3 and types 7.5. A run finishes in the background; the watcher calls `onReportWritten` (`state/runWatcher.ts:34`), and the report refetches to v4 where the agent scored D at 4.0. The dialog now shows "Currently 4.0" and the prop moves to v4. Save sends `baseVersion: 4` with `setScore 7.5, manual: true`, so the server accepts it and the user's manual score replaces the agent's new score without the user having reviewed v4. The 409 path (`ScoreEditor.tsx:52`) never fires because the base moved with the props.
- Fix: capture `baseVersion` when the editor opens (as `useEditGuard` does for Prototype and Plan). If the report version moves while the dialog is open, show a "changed on the server" banner and require an explicit confirm before save.

**N-P1-2 A stream that is given up on while the run is still active is shown as failed, and the completion is then missed**
- Evidence: `state/runStore.ts:242-270`. When the events stream is fatal, the status endpoint is asked. Only `done` and `error` are handled; any other state (queued or running) falls into `else unavailable()` (`:266-268`), which dispatches a synthetic `run.error` "This run is no longer available" (`:244-247`). The reducer then sets `phase: "error"` (`:214`), and Cancel disappears because it is shown only for `phase === "running"` (`features/desk/index.tsx:114`). `state/runWatcher.ts:41-43` untracks a still-running run (`else untrackRun(runId)`), so no terminal invalidation fires. Nothing re-tracks it until the Shell's runs query refetches, which needs a window focus after 30 s (`state/useQuery.ts:189-196`) or another run invalidation.
- Scenario: a non-retryable 4xx from `/v1/runs/:id/events` (any status except 408 and 429, `packages/events/src/subscribe.ts:49-50`, `:148-150`) while the run is still running. The Desk reports "Failed / no longer available" and hides Cancel. The run finishes, and the Report, Versions and stage screens keep the pre-run data until the window regains focus.
- Fix: when status is queued or running, keep the Desk in `running` and retry the subscription with backoff (or poll status every few seconds) instead of giving up. In the watcher, keep the run tracked until a terminal state is seen.

### P2

**N-P2-1 Two SSE streams per active run, and the run-count limit can exceed the browser connection limit**
- Evidence: Desk `useRun` (`features/desk/index.tsx:30` to `state/runStore.ts:238`) and the watcher's own `subscribeRun` (`state/runWatcher.ts:31`) both open `/v1/runs/:id/events` for the same run. Up to 5 concurrent runs per idea are allowed (`features/settings/index.tsx:71`, `maxRuns` 1 to 5). Watchers can hold up to 10 (`runWatcher.ts:9`).
- Scenario: maxRuns is 5, the Desk is open on one of them, and a chat turn is streaming. That is 5 watcher streams, 1 Desk stream and 1 chat stream, against the typical 6-connection-per-origin limit on HTTP/1.1 (the local server is plain HTTP, Node, 127.0.0.1). Plain fetches can then queue behind the open streams. This is a mechanism, not a measured failure.
- Fix: one stream per run, owned by a shared run store that the Desk, chat and watcher all read.

**N-P2-2 Chat re-renders the whole transcript on every streamed delta**
- Evidence: `useRun(turn?.turnId)` lives in `ChatPanel` (`features/chat/ChatPanel.tsx:108`), and `messages.map(SavedMessage)` (`:372-374`) and `LiveAgent` re-render with it. `SavedMessage` is not memoised (no `React.memo` in `apps/web`).
- Fix: move the live stream into a child component, or memoise `SavedMessage` (its props `m` and `cards` are stable).

**N-P2-3 Chat stays on the live view if the post-run reload fails**
- Evidence: `ChatPanel.tsx:182-193`. The turn is marked `settled` only when `loadSession` returns ok (`:186-188`). `turnLive` (`:170`) then keeps `shownSession` undefined (`:171`), and the reload effect returns early (`:173`). Nothing retries.
- Scenario: a network failure at the moment a turn ends. The panel keeps showing the live transcript (not wrong text) and does not reload the saved conversation until a new turn or a refresh.
- Fix: retry the load, or settle with a visible notice on failure.

**N-P2-4 Profile documents poll forever while any document is pending**
- Evidence: `features/profile/Documents.tsx:43-47` polls every 1.5 s (`POLL_MS`, `:11`) with no cap or backoff while any document is `queued` or `processing`.
- Scenario: a document stuck in `queued` (for example a stopped worker) causes about 40 list requests per minute for as long as the Profile page stays open.
- Fix: back off after N polls, or stop after a bounded time and offer a manual refresh.

**N-P2-5 Workspace makes one `runs.list` request per idea row**
- Evidence: `features/workspace/index.tsx:31-35` (`useLatestRun`), called by `RunCell` (`:102`) and `UpdatedCell` (`:103`) for every row. The requests share the cache key, so each idea costs one request.
- Scenario: a workspace with many ideas fires one request per idea on load.
- Fix: return the latest run in the ideas list payload, or add a batch endpoint.

**N-P2-6 Stage PUTs have no base-version check; the client guard fails open**
- Evidence: `services/api/src/stages.ts:286-299` (`PUT /ideas/:id/prototype`) ignores any client base version. The plan PUT (`:325` onward) does the same. On the client, `stages/common.tsx:161-163` lets the save proceed when the verifying GET fails, and there is a window between the check (`:153-160`) and the PUT.
- Fix: send `baseVersion` and have the API reject a mismatch with 409. Until then the client guard is advisory.

**N-P2-7 Watcher eviction silently drops a live run**
- Evidence: `state/runWatcher.ts:18-21` evicts the oldest watcher when more than 10 are tracked, with no terminal invalidation for the evicted run.
- Scenario: more than 10 runs active at once. Requires several ideas running in parallel, so it is unlikely at current limits.
- Fix: never evict a run that is still active. Reject the new one, or raise the cap.

**N-P2-8 Versions view resets picks and URL in an effect when the latest version changes**
- Evidence: `features/versions/index.tsx:121-127`.
- Fix: key `VersionsView` by `ideaId` and `latest.version`, which resets picks without an effect. The URL reset can stay in the handler path.

## 4. eslint-disable of react-hooks/exhaustive-deps (3 remaining)

| Location | Justified? |
|---|---|
| `features/desk/index.tsx:52-53` (`[cards, extras.length]`) | **No.** `groups` uses the contents of `extras`, not only its length. Fix: build `extras` inside the memo from `cards` and `list`, then depend on `[cards, list]`. |
| `features/chat/ChatPanel.tsx:139` (`[sessionParam, mine, routeScope]`) | **Partly.** The comment is right that `active` and the setter must not be triggers. The effect reads `active` without a dep, so an active-turn change alone does not re-sync the URL. This is intended, but a ref for `active` would make it explicit. |
| `features/chat/ChatPanel.tsx:224` (`[routeScope]`) | **Yes.** It runs in the same commit as the route change, so `cursor.running`, `turn` and `cursor.clear` are current. |

## 5. Checks with no finding

- StrictMode double subscribe: `useQuery` restarts an aborted fetch (`state/useQuery.ts:255`). `useRun` aborts on cleanup (`runStore.ts:274`), and the watcher is idempotent per run (`runWatcher.ts:17`).
- Fast navigation: `ChatPanel.loadSession` uses a sequence guard (`ChatPanel.tsx:146-168`). `useEngine` uses a `live` flag (`report/index.tsx:43-52`). `Workspace.open` aborts on unmount (`workspace/index.tsx:67`).
- Missing cleanup: intervals (`Documents.tsx:45-46`), stream and abort (`runStore.ts:274`), window listeners (`useQuery.ts:200-208` register once, module-level, acceptable), MutationObserver (`Shell.tsx:125-133`).
- No `dangerouslySetInnerHTML` was checked in this pass beyond the original audit's note.

## 6. Counts

- Original P0: 2 open of 2 (both closed).
- Original P1: 1 open of 9 (P1-9, chat effect complexity; the user-visible part is fixed).
- Original P2: 11 open of 15 listed (the footer says 16).
- New: P0 0, **P1 2** (N-P1-1, N-P1-2), **P2 8** (N-P2-1 to N-P2-8).
