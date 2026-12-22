---
name: deliver-phase
description: Deliver one phase of the MVP plan (docs/delivery/phase-N.md) with the orchestrator + cheap-worker swarm loop, shipped as small PRs that are merged once every CI gate is green. Use when the user says "deliver phase N", "start phase N" or "/deliver-phase N".
---

# Deliver phase N

Argument: the phase number (1–5). Without one, pick the lowest phase whose progress file is missing or unfinished in `docs/delivery/progress/`.

You are the **orchestrator**. Follow `docs/delivery/LOOP.md` exactly; the phase doc adds work packages, owners, acceptance criteria and the exit gate.

## Steps

1. Read `docs/delivery/LOOP.md`, `docs/delivery/phase-N.md`, `docs/adr/*`, and the `CLAUDE.md` of every directory the phase touches.
2. **Sync** (LOOP §0): `main` up to date, previous phase merged. Run the baseline commands; write them to `docs/delivery/progress/phase-N.md`. Each WP gets its own branch `p<N>/<wp-slug>` from `main`.
3. **Plan** (§1): expand WPs into tasks with owner, model, owned files, acceptance and test command, ordered in rounds. Scouts on `haiku` for facts.
4. **Contracts** (§2) with `contract-steward` on `sonnet`, alone, if the phase changes payloads.
5. **Interfaces** (§3): write seams and failing acceptance tests yourself; commit them.
6. **Fan-out** (§4): spawn each round's workers in one message, `model: "sonnet"` (mechanics and scouts `"haiku"`), max 5 at once, disjoint file ownership, using the brief template in LOOP.md. Run them in the background and wait for notifications.
7. **Integrate and fix** (§5–6): verify ownership with `git diff --stat`, apply shared-file edits, run tests, route failures back with `SendMessage` (≤3 rounds), then take over or re-scope.
8. **Review** (§7): `reviewer` and `security-reviewer` on `sonnet` in parallel on each PR's diff before opening it; triage; fix.
9. **Gate** (§8): per PR, the CI gates; at the end of the phase, every exit-gate command fresh on `main`; paste summaries into the progress file. Never report a skipped or failed check as passing.
10. **Deliver** (§9), per WP: push the branch, open a PR with `mcp__github__create_pull_request`, wait for every CI check (`gh pr checks <n> --watch`), and when all are green merge it (standalone PRs: squash via `mcp__github__merge_pull_request`; stacked PRs: merge commits via the async merge endpoint, see LOOP §9; no AI attribution in the commit). Red: fix on the branch and push again; never merge red, weaken a check or force-push. Then pull `main` and start the next WP's branch.
11. **Report** (§10) to the user: shipped, merged PR links, gate numbers, deferred items, how to try it.

Stop and ask the user on any LOOP.md stop condition.
