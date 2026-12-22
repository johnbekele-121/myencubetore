# Phase 2 progress: Local-first platform

Branch `phase-2-local-platform` (base tag `phase-2-base`). Orchestrator: Opus. Workers: sonnet.

## Baseline (before changes)
pytest 267 · ruff clean · contracts 3 · api 10 · events 3 · infra 3 failed (removed here) · cargo 27

## Toolchain notes
- rustup toolchain 1.90 (pinned by rust-toolchain.toml) has the wasm32 target; Homebrew cargo shadows it on PATH, so wasm builds call `~/.cargo/bin/cargo` / rustup explicitly.

## Rounds
- [x] R0 orchestrator: deleted `infra/`, `engines/engine-lambda/`, `tools/build-lambdas.sh`, `.claude/agents/infra-dev.md`, `services/api/src/lambda.ts`, unused `byok.py`; dropped infra from the pnpm workspace
- [x] R1 WP-C contracts (runs.schema.json, run.done.rejected) · WP2a engine-py (PyO3) · WP2b engine-wasm + @mye/engine · WP3 SQLite repo
  - Commits 2d2640b (contracts), 36900d6 (engine-py; release profile now `panic = "unwind"` so an engine panic can't abort the host), 5e083e8 (SQLite; `onlyBuiltDependencies: [better-sqlite3]`), b66f4e2 (@mye/engine; wasm 1.34 MB, wasm-bindgen-cli 0.2.130 via rustup cargo).
  - Seam written by orchestrator before R2: `services/api/src/auth.ts` (internal bearer token, constant-time compare, LOCAL_USER_ID).
- [x] R2 WP2c+WP4 Python: in-process engine transport, agents HTTP server, Node event publisher, profile scaffold, py-kit AWS removal · WP5 Node: server, SSE relay, runs proxy, packages/events SSE client, chat scaffold · WP8 API: wasm engine client, ownership enforcement, internal token
- [x] R3 WP6 dev runner + smoke-local + CI workflow · WP7 docs and rules
  - Commits 8f198dd (py-kit), 121ec27 (agents server, page cache, profile), f0c8433 (api engine, auth, ownership), 16b08f3 (sink 409), 5261f27 (Node server, relay, events SSE client, chat).
  - Commits fdbbf3b (dev runner, smoke, CI), dc23aa1 (docs and rules), c06c273 (schema wording).
- [x] Review: reviewer (2 high, 6 medium, 7 low) + security-reviewer (2 high, 4 medium, 7 low)
- [x] Fix round 1 (3 workers): fb3e03a (events client), 22adbe5 (api guard, limits, validation, relay), a261c31 (Python lifecycle, publisher, Host check)
- [x] Exit gate · PR

## Review triage
Fixed:
- Cross-site and DNS-rebinding use of the local server (Host allow-list, JSON content-type, Origin and Sec-Fetch-Site checks on Node; Host allow-list on Python).
- SSE: subscriber cap (64), 30 min lifetime, 404 for unknown runs, abort cleanup; terminal events delivered past seq gaps; api events in their own lane.
- Pre-start validation failures and early cancels now publish exactly one run.error.
- NodeEventPublisher no longer blocks on a rejected batch; hard-bounded queue.
- Founder patches limited to an allow-list; edge schema validation (400, not 500); body limits.
- Relay: events + run state in one transaction, no events after a run ends, per-run cap, periodic purge; ideaId race.
- Private file modes for the DB, page cache and event mirror; token registered for redaction; minimal Python /health.
Deferred:
- `cancelled` is not a run.error code; cancels report `internal` + "cancelled" (contract change, phase 3).
- versions/patches keyed by idea id only (single-user runtime; revisit with multi-user).
- No test that a relay fan-out failure leaves the request successful (code catches and logs).
- `.claude/settings.json` still allows `cargo-lambda` and `tools/build-lambdas.sh` commands; left for the user to prune (permission settings are not edited by the loop).

## Exit gate (fresh, after fix round 1)
- `pnpm check`: exit 0. pytest 326 · ruff clean · api 97 (+1 skipped) · events 15 · engine 5 · contracts 4 · chat 1 · cargo 31 · fmt/clippy clean · no gen drift.
- AWS grep: only `services/agents/tests/test_router.py` (the test that forbids vendor SDK imports).
- `node tools/smoke-local.mjs`: OK. Healthy in 0.64 s; all 11 personas, report v12, no failed personas, run 0.2–0.4 s.
- `pnpm dev`: ready in 537 ms. Idle RSS: Node server 82 MB (target < 150), Python 47 MB (target < 200). Clean shutdown, ports freed.

