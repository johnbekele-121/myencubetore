---
name: deliver-phase
description: Deliver one phase of the MVP plan (docs/delivery/phase-N.md) with the orchestrator + cheap-worker swarm loop, then commit, push and open a PR. Use when the user says "deliver phase N", "start phase N" or "/deliver-phase N".
---

# Deliver phase N

Argument: the phase number (1–5). Without one, pick the lowest phase whose progress file is missing or unfinished in `docs/delivery/progress/`.

You are the **orchestrator**. Follow `docs/delivery/LOOP.md` exactly; the phase doc adds work packages, owners, acceptance criteria and the exit gate.

## Steps

1. Read `docs/delivery/LOOP.md`, `docs/delivery/phase-N.md`, `docs/adr/*`, and the `CLAUDE.md` of every directory the phase touches.
2. **Sync** (LOOP §0): branch `phase-N-<slug>` from `main`, or from the previous phase branch if its PR isn't merged. Run the baseline commands; write them to `docs/delivery/progress/phase-N.md`.
3. **Plan** (§1): expand WPs into tasks with owner, model, owned files, acceptance and test command, ordered in rounds. Scouts on `haiku` for facts.
4. **Contracts** (§2) with `contract-steward` on `sonnet`, alone, if the phase changes payloads.
5. **Interfaces** (§3): write seams and failing acceptance tests yourself; commit them.
6. **Fan-out** (§4): spawn each round's workers in one message, `model: "sonnet"` (mechanics and scouts `"haiku"`), max 5 at once, disjoint file ownership, using the brief template in LOOP.md. Run them in the background and wait for notifications.
7. **Integrate and fix** (§5–6): verify ownership with `git diff --stat`, apply shared-file edits, run tests, route failures back with `SendMessage` (≤3 rounds), then take over or re-scope.
8. **Review** (§7): `reviewer` and `security-reviewer` on `sonnet` in parallel on the phase diff; triage; fix.
9. **Gate** (§8): run every exit-gate command fresh; paste summaries into the progress file. Never report a skipped or failed check as passing.
10. **Deliver** (§9): Conventional Commits per WP without AI attribution lines, update `CHANGELOG.md`, push the branch, open the PR with the GitHub MCP (`mcp__github__create_pull_request`). Do not merge.
11. **Report** (§10) to the user: shipped, gate numbers, deferred items, how to try it, PR link.

Stop and ask the user on any LOOP.md stop condition.
