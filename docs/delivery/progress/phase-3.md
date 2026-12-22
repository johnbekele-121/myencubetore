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
- [x] R5 review fix round, one worker per branch: vault (0b7270d), settings Python + Node proxy (7ffcc87), search/fetch (1f74705)
- [x] R6 merge forward. Integration found and fixed: nested AgentsDb transactions (savepoints, 70d775e), vault WAL checkpoint inside a transaction (441bb72), real-mode run_tools calling a removed accessor (93a1b40), router budget accessed through private fields (db8340a). Local semgrep found formatted savepoint SQL and two wording false positives (5e76aa1, 437f34e).

## Review findings (PRs 2–4)

Security: H1 saved key could be sent to a repointed URL via Test · H2 fetched pages not marked untrusted · M1 probe reachable link-local/metadata · M2 decompression bomb · M3 HTML parse on the event loop · M4 pooled TLS reuse · M5 master-key backend flip · M6 non-atomic key file · M7 native search outside the budget · L1–L10 smaller items.
Correctness: H1 saved providers replaced env providers · H2 vault flip · M1 probe without `/models` · M2 non-chat probe model · M3 tool-mode detection · M4 Node/Python timeouts · M5 status-code parity · M6 native-search URL/headers/fallback · M7 fetch input errors · M8 keyring blocks the loop · M9 plain-text 500s · L1–L7.
All routed to the R5 fix workers; deferrals are listed below when they report.

## Exit gate (local, p3/settings-smoke head)

- `pnpm check`: exit 0 · pytest 611 · api 117 (+1 skipped) · events 30 · engine 10 · contracts 9 · chat 2 · cargo 31.
- `uv run pytest services/agents -q -k "vault or settings or search or fetch or budget"`: 260 passed.
- `node tools/smoke-local.mjs --settings`: OK (healthy 635 ms; save 51 ms, test 38 ms, run 137 ms; report v3; 6 chat calls, all with the bearer).
- `node tools/smoke-local.mjs`: OK (RSS node 259 MB, python 76 MB).
- Security scans, same commands as CI: gitleaks (38 commits) no leaks · osv-scanner no issues · pnpm audit none · cargo-deny ok · semgrep 0 findings · zizmor 0 · actionlint ok · ruff S clean.
- GitHub CI: green on every PR once billing was fixed (#4–#9, #11; 12/12 checks each). CI caught one bug the local runs missed: `smoke --settings` printed OK but exited 1 (fixed in 40a87af).
- Manual real-key proxy check: not done (optional in the phase doc).

## Deferred (with reasons)

- Native search falls back to "off", never to a Brave/Tavily key: the vendor of a stored search key is only known when the saved backend names it. Storing the vendor next to the key is a settings change for phase 4's settings UI.
- Provider URL link-local check is literal-only (no DNS resolution at save time); the fetcher does resolve and pin. Acceptable for a single-user local app.
- `unregister_secret` also unmasks an identical value registered elsewhere (e.g. the same key in env): redact keeps a set, not counts.
- Brave/Tavily responses are capped after decoding (trusted vendor APIs), not with identity encoding.
- `vault_meta` is created by the vault (`CREATE TABLE IF NOT EXISTS`) rather than an AgentsDb migration.
- `ruff format --check` still not in CI (35 files to reformat; separate PR).

## Merged

- #3 CI gates and procedure · #4 contract · #5 vault · #6 settings · #7 search · #8 budget · #9 smoke and docs (stack merged into `p3/settings-contract`) · #11 brings the stack to `main` (235b47e).
- Exit gate re-run fresh on `main` @ 235b47e: `pnpm check` exit 0 (pytest 612, api 117, events 30, engine 10, contracts 9, chat 2, cargo 31) · phase-3 tests 260 · `smoke --settings` exit 0 · `smoke` exit 0 (RSS node 284 MB, python 86 MB).
