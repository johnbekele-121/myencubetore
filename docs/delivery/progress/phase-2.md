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
- [ ] R2 WP2c+WP4 Python: in-process engine transport, agents HTTP server, Node event publisher, profile scaffold, py-kit AWS removal · WP5 Node: server, SSE relay, runs proxy, packages/events SSE client, chat scaffold · WP8 API: wasm engine client, ownership enforcement, internal token
- [ ] R3 WP6 dev runner + smoke-local + CI workflow · WP7 docs and rules
- [ ] Review · fix · exit gate · PR
