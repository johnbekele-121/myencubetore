# Phase 3 progress: Settings, keys and search

Orchestrator: Opus. Workers: sonnet. Delivery: small stacked PRs, each merged when every CI gate is green (LOOP §9).

## Status of CI

GitHub Actions is blocked by account billing ("recent account payments have failed or your spending limit needs to be increased"). The user chose: build now, open PRs, merge only once GitHub runs the checks green. PR #3 (CI gates + procedure) must merge first; phase-3 PRs stack on it.

## Baseline (p3/settings-contract from phase-2-local-platform @ PR #3 head)

`pnpm check` exit 0: pytest 326 · ruff clean · api 97 (+1 skipped) · events 30 · engine 10 · contracts 4 · chat 2 · cargo 31.

## PR stack

1. `p3/settings-contract`: WP1 settings contract, `cancelled` run.error code, seams (`agents_db.py`, `seams.py`).
2. `p3/key-vault`: WP2.
3. `p3/settings-api`: WP3 + Node `/v1/settings/*` proxy.
4. `p3/search-fetch`: WP4 + server wiring.
5. `p3/budget-cost`: WP5.
6. `p3/settings-smoke`: `smoke-local.mjs --settings`, docs, CHANGELOG, exit gate.

## Rounds

- [x] R1 WP1 contract (aca4c5a) + seams written by the orchestrator
- [x] R2 WP2 vault (a1bc179) · WP3 settings API + router reload + Node proxy (0bf540d) · WP4 search/fetch (903112d) · review fixes for PR 1 (c9b7422)
- [x] R3 WP5 budget and cost, server wiring (88723ca)
- [x] R4 smoke --settings with a local mock LLM (9d6b9e6): `healthy in 531 ms; save provider 49 ms, test connection 36 ms, run 127 ms; report v3, tokens in 3360 out 56; all 6 chat calls carried the bearer`
- [x] Contract follow-up: `Provider.origin` saved|env (9bb4898), merged up the stack
- [ ] R5 review fix round (security + correctness reviews of PRs 2–4): vault, settings (Python + Node), search, each on its own branch
- [ ] R6 merge forward, docs, exit gate

## Review findings (PRs 2–4)

Security: H1 saved key could be sent to a repointed URL via Test · H2 fetched pages not marked untrusted · M1 probe reachable link-local/metadata · M2 decompression bomb · M3 HTML parse on the event loop · M4 pooled TLS reuse · M5 master-key backend flip · M6 non-atomic key file · M7 native search outside the budget · L1–L10 smaller items.
Correctness: H1 saved providers replaced env providers · H2 vault flip · M1 probe without `/models` · M2 non-chat probe model · M3 tool-mode detection · M4 Node/Python timeouts · M5 status-code parity · M6 native-search URL/headers/fallback · M7 fetch input errors · M8 keyring blocks the loop · M9 plain-text 500s · L1–L7.
All routed to the R5 fix workers; deferrals are listed below when they report.
