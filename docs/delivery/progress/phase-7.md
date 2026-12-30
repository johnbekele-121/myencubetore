# Phase 7 progress: Decision-grade due diligence

Status: **IN PROGRESS.** Not complete. WP1, WP2 and WP3 have shipped in part. WP4 to WP7 have not started, and the phase exit gate has not been run.

Delivery: one PR per work package, squash-merged when every CI check is green. Each change was checked in the running app on isolated data where noted below.

## Work packages

| WP         | What                                                   | PR  | State                   |
| ---------- | ------------------------------------------------------ | --- | ----------------------- |
| WP1        | Guided idea intake                                     | #55 | Shipped before this run |
| WP3        | Profile clarification questions                        | #56 | Shipped before this run |
| WP2 part 1 | Rubric-based scoring model                             | #57 | Shipped before this run |
| WP2 part 2 | Re-score on answer: contracts, score engine, ADR-0002  | #58 | Merged 2026-12-30       |
| WP2 part 2 | Re-score on answer: agents, bounded turn, RescoreGuard | #60 | Merged 2026-12-30       |
| WP2 part 2 | Re-score on answer: web                                | #61 | Merged 2026-12-30       |
| WP2 part 2 | Re-score on answer: API and end-to-end specs           | #62 | Merged 2026-12-30       |
| WP2 part 2 | Fix: answering a question again after a re-check       | #64 | Merged 2026-12-30       |
| WP4        | Founder fit per idea                                   | —   | Not started             |
| WP5        | Evidence depth and repeatability                       | —   | Not started             |
| WP6        | Investment memo                                        | —   | Not started             |
| WP7        | Exit: real-model re-run, before and after              | —   | Not started             |

WP2 is not closed: its calibration run on real briefs has not been done (see Not done yet).

## Shipped before this run

- #55 guided idea intake (WP1)
- #56 profile clarification questions (WP3)
- #57 rubric-based scoring model with confidence, dealbreakers and five verdicts (WP2 part 1)

## Shipped in this run: re-score on answer (WP2 part 2)

Four PRs, each squash-merged on 2026-12-30 after all 11 CI jobs were green:

- #58 contracts and score engine: `adjustScore` adds evidence, ownership rule, ADR-0002 re-score decisions, saved-reports guard test.
- #60 agents: bounded re-score turn, internal route, `RescoreGuard`. Replaces #59, which was closed unmerged after the secret scan flagged a made-up test sentence.
- #61 web: status line, desk rows, cross-screen follow, workspace fixes.
- #62 API: start and retry routes, allow-list, migration 9 (nullable `questions.rescore_json`), end-to-end specs.
- #64 fix: answering a question again after its re-check had run failed, because the agents-side question model rejected the new `rescore` field (422 from the agents service, shown to the founder as "The evaluator is unavailable"). Found by reading the code after #62 merged, reproduced on `main`, fixed, and covered by a test that fails if a question property is added to the contract without the Python side.

## Gate on the integrated branch

Run by the orchestrator before the WP2 part 2 PRs were sliced.

| Check                                                   | Result                                                   |
| ------------------------------------------------------- | -------------------------------------------------------- |
| `pnpm gen`                                              | no drift                                                 |
| `pnpm check`                                            | pass (1,703 Python tests at that point)                  |
| `pnpm smoke`, `pnpm smoke:settings`                     | pass                                                     |
| Offline persona evals                                   | 63 of 63                                                 |
| API coverage: lines / statements / branches / functions | 96.48 / 94.96 / 89.48 / 95.52 (floors 84 / 83 / 74 / 85) |
| Python coverage                                         | 93.65% (floor 88)                                        |
| End-to-end                                              | 3 passed                                                 |
| Score-engine golden tests                               | additions only                                           |

After review fixes, at the merge of #62:

| Suite  | Result                |
| ------ | --------------------- |
| API    | 585 passed, 1 skipped |
| Web    | 532 passed            |
| Python | 1,725 passed          |

`main` is identical to the integrated branch that was gated.

## Verified in the running app (2026-12-30)

Run with a scripted (mock) model on isolated data. The API, database, engine, web UI and event stream were real.

- An accepted answer moved "Customer pull" from 7 to 8.
- Q&A showed "Customer pull moved from 7 to 8".
- The report showed the new score without a reload after leaving Q&A.
- The Agent desk showed "Done 7 → 8".
- Version 13 was authored by Customer Voice, and only Customer pull changed (overall 7.0 to 7.2).
- A score set by hand stayed unchanged, with the note "You set this score yourself, so it was left as it is."
- The status survived a reload.

A second check covered the answer-again path, using a scripted model with an added "partial" reply (the repo's scripted model has none). With the fix:

- A partial answer moved Customer pull from 7 to 8.
- Answering the same question again was accepted and moved it from 8 to 9.
- Versions 13 and 15 were authored by Customer Voice.

Without the fix (`main` at bcf5216): the second answer returned 502 and the score stayed at 8.

Not exercised in the app: the unchanged, failed and Retry paths. These are covered by tests only.

## Not done yet

- No run with a real model.
- No before/after measurement.
- No calibration run (WP2 acceptance: three made-up briefs, strong, weak and unclear).
- WP4 founder fit per idea, WP5 evidence depth, WP6 investment memo and WP7 exit are not started.
- The phase exit gate has not been run.

## Decisions (ADR-0002, 2026-12-29)

- An answer never changes a score set by hand.
- Only a persona that owns no dimension may link its question to another dimension.
- `adjustScore` adds evidence; `setScore` replaces.
- A re-score may cite a finding from any answer sent to it.
- A move above one point is refused when every answer sent is partial.
- No total cap on movement.

## Known limits and follow-ups

- A crash exactly between writing the new version and marking the re-check done could still allow a retry.
- A change fully clamped by the 1 to 10 scale is kept in memory only.
- Re-scores share the two-run limit with due-diligence runs.
- Skip notes, failure notes and retry refusals are free strings (contract enums planned).
- The "no finding" failure offers Retry, although the API refuses it.
- A re-score that reads a report over 12,000 characters sees it truncated.
- Each running re-check can hold two event streams.
- ADR-0002 line 77 does not yet say that accepted answers are kept first at the evidence limit.
- Finding ids and evidence ids share no id pattern.
- The repo's scripted model cannot return a partial verdict, so no end-to-end test covers the answer-again path.
- One question can move a score more than once (a partial answer, then an accepted one); there is no total cap by decision.

## Seen in the running app, not yet triaged

- The original run's desk row shows the re-scored value.
- "Report updated to vN" disappears after leaving Q&A and returning.
- A hand-set score still shows High confidence and cited sources.
- Q&A shows the raw dimension key "customer".
- A 409 console error on intake for each new idea.
- After answering again, the same card shows "Report updated to v14" and "See what changed in v15".
