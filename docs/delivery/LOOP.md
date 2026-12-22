# The delivery loop

How every phase is written, tested, built and delivered: **one orchestrator, a swarm of cheaper workers**. The phase docs add phase-specific steps on top of this.

## Roles and model tiers

| Role             | Who                                                                                                                                            | Model                      | Does                                                                                                                                                                                    | Never does                                                                                |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| **Orchestrator** | main Claude Code session                                                                                                                       | strongest available (Opus) | Reads the phase doc, expands WPs into tasks, writes interfaces and acceptance-test skeletons, briefs workers, integrates, runs gates, triages review findings, commits, pushes, reports | Bulk implementation that a worker can do from a clear brief                               |
| **Worker**       | project subagents: `python-agent-dev`, `ts-service-dev`, `web-dev`, `rust-engine-dev`, `contract-steward`, `test-engineer`, `persona-designer` | `sonnet`                   | Implements one task inside the files it owns, makes its tests pass, reports what changed and what it could not do                                                                       | Edits files outside its ownership list; changes contracts unless it is `contract-steward` |
| **Scout**        | `Explore`                                                                                                                                      | `haiku`                    | Fact lookups across many files ("where is X used", "which tests cover Y")                                                                                                               | Edits                                                                                     |
| **Mechanic**     | `general-purpose`                                                                                                                              | `haiku`                    | Mechanical edits with an exact spec: lint fixes, renames, moving files, deleting a file list                                                                                            | Design decisions                                                                          |
| **Reviewer**     | `reviewer`, `security-reviewer`                                                                                                                | `sonnet`                   | Fresh-context review of the phase diff                                                                                                                                                  | Edits                                                                                     |

Rules for the swarm:

- **Delegate by directory** (root `CLAUDE.md`): the subagent that owns a path changes it.
- **Disjoint ownership.** Two workers running at the same time never own the same file. Shared files (package manifests, lockfiles, `__init__.py` exports) are edited by the orchestrator after workers finish.
- **Interface first.** The orchestrator writes the types/protocols and stub signatures that parallel workers code against, before fan-out.
- **At most 5 workers at once.** More costs more than it saves in integration.
- **Narrow briefs.** A worker gets only what it needs (see brief template). Continue a worker with `SendMessage` instead of spawning a new one, so its context is reused.

## The loop

```
0 SYNC ─► 1 PLAN ─► 2 CONTRACTS ─► 3 INTERFACES ─► 4 FAN-OUT ─► 5 INTEGRATE ─► 6 FIX ─┐
                                                                     ▲                │ ≤3 rounds
                                                                     └────────────────┘
                                                   ─► 7 REVIEW ─► 8 GATE ─► 9 DELIVER ─► 10 REPORT
```

### 0. Sync

1. `git switch main && git pull`. The previous phase must be merged; if its last PR is still open and green, merge it first (§9).
2. Run the phase's **baseline commands** (listed in the phase doc). Record results at the top of `docs/delivery/progress/phase-<N>.md`. A red baseline outside the phase's scope is noted, not fixed, unless the phase doc says so.
3. Work happens on short-lived branches cut from `main`, one per pull request (§9): `p<N>/<wp-slug>`, for example `p3/key-vault`. Never commit to `main` directly.

### 1. Plan

1. Read the phase doc, `docs/architecture.md`, ADRs and the `CLAUDE.md` of every directory you will touch.
2. Dispatch scouts (haiku, parallel) for any fact you need that is not in the docs.
3. Write `docs/delivery/progress/phase-<N>.md`: one checklist item per task, each with owner subagent, model, owned files, acceptance criteria and the exact test command. Order tasks into **rounds**: a task goes in the earliest round whose inputs are all done.

### 2. Contracts

If the phase changes any cross-service payload, `contract-steward` (sonnet) does it first, alone: edit schema → `pnpm gen` → update hand-written Python mirror (`packages/py-kit/src/mye_kit/contracts.py`) → contract tests. Gate: `pnpm --filter @mye/contracts test && uv run pytest packages/py-kit -q`. Nothing else starts until this is green.

### 3. Interfaces

The orchestrator writes the shared seams: protocols/ABCs, dataclasses, function signatures with `raise NotImplementedError`, module layout, and **failing acceptance tests** that encode the WP acceptance criteria. Commit them on the branch (`chore(<scope>): interfaces for <wp>`). Workers code against these; they may extend but not change a signature without asking.

### 4. Fan-out

Spawn the round's workers **in one message** (parallel). Use the brief template below. Run them in the background; do not duplicate their work while waiting.

### 5. Integrate

When a round finishes:

1. Read each worker's report. Check its claimed file list with `git status` / `git diff --stat`; revert edits outside its ownership.
2. Apply shared-file edits (manifests, exports) yourself.
3. Run the round's test commands, then the phase gate commands.

### 6. Fix (max 3 rounds per failure)

- Route each failure to the worker that owns the failing file, via `SendMessage`, with the exact command and the first failing assertion.
- After 3 failed rounds on the same failure, the orchestrator takes it over or re-scopes the task (split it, change the approach, or move it to a later phase and record why).
- Never weaken a test to make it pass. Never mark a check green that was skipped.

### 7. Review

Spawn `reviewer` and `security-reviewer` (sonnet) **in parallel** on each PR's diff (`git diff main...HEAD`) before opening it; for a small mechanical PR one `reviewer` pass is enough. Give them the diff and the phase doc, not your conclusions. Triage each finding: fix (route to owner), reject with a one-line reason, or defer to a later phase in the progress file. Re-run the gate after fixes.

### 8. Gate

Every item in the phase's **exit gate** passes, run fresh, by the orchestrator. Paste the summary lines into the progress file. If an item cannot pass for a reason outside the phase, stop and report instead of delivering.

### 9. Deliver: small PRs, merged when green

A phase ships as **several small pull requests**, not one. Each PR is one work package, or a few WPs from the same round that only make sense together. Target under ~1,500 changed lines (generated code and lockfiles excluded).

For each PR:

1. Branch `p<N>/<wp-slug>` from an up-to-date `main`. Commit with Conventional Commits (`feat(agents): …`, `fix(api): …`). No AI co-author or attribution lines.
2. Before pushing, run the WP's tests and the narrow gate locally (`pnpm check` when the WP crosses packages).
3. Push and open the PR with the GitHub MCP (`mcp__github__create_pull_request`). Title: the Conventional Commit summary. Body: what and why, WP ids, test output, anything deferred.
4. Wait for **every** CI check to finish (`gh pr checks <n> --watch`). The required gates are the jobs in `.github/workflows/ci.yml` and `security.yml`: contracts drift, TypeScript, Python, Rust, smoke, workflow lint, secret scan, dependency scan, Rust supply chain, SAST and workflow security.
5. **All green:** merge it yourself. A standalone PR into `main` is squash-merged with the GitHub MCP (`mcp__github__merge_pull_request`, `merge_method: "squash"`); the commit title is the PR title and the message has no AI attribution lines. Prefer cutting every WP branch from `main` so PRs stay standalone. If PRs must stack, merge them with merge commits (squashing one rewrites the history under the PRs above it); GitHub requires the asynchronous endpoint for stacked PRs (`PUT /repos/{owner}/{repo}/pulls/{n}/merge-async`), which merges the PR and every open PR below it. Then `git switch main && git pull` and cut the next branch from there.
6. **Any red:** read the failing job's log (`gh run view <id> --log-failed`), fix on the same branch, push again. Never merge red, never skip or weaken a check to get green, never force-push. To pick up newer `main`, merge `main` into the branch rather than rebasing.
7. Parallel workers in one round may each produce a PR; merge them one at a time, re-running CI after merging `main` into the next one when they touch shared files.

When the phase's last PR is merged: update `CHANGELOG.md` (Unreleased) and the progress file in a final small PR (or with the last WP), and run the phase **exit gate** on `main`.

### 10. Report

Tell the user: what shipped, the merged PR links, gate results with numbers, what was deferred and why, and how to try it. Then start the next phase if the user asked for continuous delivery.

## Worker brief template

```
Goal: <one sentence, user-visible outcome>
Phase/WP: phase-<N> WP<k> — read docs/delivery/phase-<N>.md §WP<k>
You own (only edit these): <paths/globs>
Read first: <files with the interfaces you code against>, <dir>/CLAUDE.md
Interfaces you must implement: <module.symbol signatures>
Do not touch: <paths owned by others running now>, packages/contracts/gen/**
Acceptance: <bullet list copied from the phase doc>
Tests that must pass: <exact commands>
Constraints: no vendor SDKs, no AWS/cloud imports, no arithmetic outside engines,
  no secrets in logs/fixtures, async I/O, keep memory bounded (stream, don't buffer).
  Test credentials must be obviously fake and low-entropy (e.g. sk-test-0000000000,
  fake-proxy-credential-0000); random-looking strings trip secret scanners.
Report back: files changed, tests run with results, anything you could not do and why.
Do not commit.
```

## Stop conditions

Stop the loop and report to the user when:

- The gate is still red after the fix and re-scope steps, or a PR's CI is still red after 3 fix pushes.
- A task needs a decision that changes the architecture or a decision recorded in an ADR (write the question, propose an answer).
- An action would be destructive beyond the phase's stated deletions, or outward-facing beyond push, PR and merging a green PR (publishing, releases, emailing, paid resources, changing repo settings).
- Token spend for the phase exceeds the budget in the phase doc.

## Cost controls

- Workers on `sonnet`, scouts and mechanics on `haiku`; the orchestrator writes only seams, tests and glue.
- One worker per WP, continued with `SendMessage`; no re-spawning for follow-ups.
- Briefs point to files instead of pasting them.
- Tests use fakes (`services/agents/src/mye_agents/fakes.py`, `httpx.MockTransport`); no network or paid model calls in CI. A real-key smoke test runs only when `MYE_SMOKE_KEY` is set.
