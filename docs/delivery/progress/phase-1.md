# Phase 1 progress: Fan-out core

Branch `phase-1-fan-out-core`. Orchestrator: Opus. Workers: sonnet; mechanics: haiku.

## Baseline (2026-12-22, before WP0)
- pytest 15 passed · ruff 18 errors · contracts 3 passed · api crash (vitest resolve) · events fail (resolve) · infra 3 failed (out of scope) · cargo: finance-engine compile error

## Rounds
- [x] R0 WP0a ruff clean (haiku) · WP0b TS test resolution (sonnet) · WP0c finance-engine lifetimes (sonnet) → all green
- [x] R1 WP1 contracts (contract-steward, sonnet) · WP2 interfaces (orchestrator)
  - note: Rust contract types are hand-written in `engines/contracts-types/src/lib.rs` (no gen.rs); WP7a adds the new ops there
- [x] R2A WP3a+4a http/config/router (30 tests) · WP3b anthropic (28) · WP3c openai-compat (19) · WP3d json shim (12) · WP4b async tools + fakes (15)
- [x] R2B WP7a score-engine ops (cargo green) · WP7b api ops (api 10 tests; create-without-text → 422 from engine validation)
- [x] R3 WP5a agent loop (14) · WP5b report view + sinks + skeleton (17) — full Python suite 151 passed
- [x] R4 WP6a orchestrator (11) · WP6b CLI (8)
- [x] WP8 review (reviewer + security-reviewer) → fix round (3 workers) → see triage below
- [x] Exit gate (run fresh by the orchestrator)
  - gen drift: none · ruff: clean · pytest: 253 passed · TS: contracts 3, api 10, events 3 passed
  - cargo fmt clean · clippy 0 errors · cargo test 27 passed, 0 failed
  - `mye-pipeline … --fake --out .mye-local/run.json`: 11/11 personas ok, 11 patches, v12, 0.37 s wall, 49 MB max RSS
  - no vendor SDK imports in services/agents/src
  - real-key smoke: skipped (MYE_SMOKE_KEY not set)

## Review triage (WP8)

reviewer: 3 high, 9 medium, 8 low · security-reviewer: 0 critical/high, 4 medium, 7 low.

Fixed in the fix round (3 parallel workers, disjoint files):
- final summary turn keeps tool specs with `tool_choice: none` (Anthropic rejects tool history without tools)
- provider outage / all-failed runs stop with `run.error{code:"provider"}` instead of reporting success
- `--api` creates the idea first (GET then POST; never re-POST an existing idea)
- `max_tokens` with pending tool calls: bounded recovery, then persona failure
- patch ownership enforced in `propose_patch` (dimensions, own findings, thesis/assumption creation by intake only, no setScenario)
- `cite` requires the whole whitespace-normalised quote (≥12 chars)
- per-turn tool-call cap, persona deadline, per-call deadline, SSE line and response size caps
- OpenAI-compatible: truncated streams raise, index-less tool calls no longer merge, quota 429 → next provider, 404 → next provider
- usage normalised across protocols; cost reported as an upper bound
- configured secrets registered for exact redaction; CLI prints no key suffixes
- BundleSink mirrors API rejections (ungrounded cites, duplicate finding ids); transient API errors retried, then recorded as rejected
- untrusted-content rule in `_shared.md`, dossiers wrapped as untrusted

Deferred (with reason):
- API-side ownership enforcement (authoritative check) → phase 2, with the API's internal-token verification (same change set in services/api)
- `rejected` patches in run events → phase 2 contract change (SSE relay work touches events anyway)
- recorded real-provider SSE fixtures → needs a key; add when `MYE_SMOKE_KEY` is available
- cache-token pricing at cache rates → phase 3 (prices move to settings)

## Real-model smoke (2026-12-22, Anthropic via the local gateway, intake + market)
- first attempt: 0 patches landed — propose_patch exposed `ops` as bare objects, so the model guessed shapes; fixed by generating the ops schema from patch.schema.json, auto-filling finding id/persona, multi-error messages
- after the fix: 2/2 personas ok, 3 patches landed (v4), thesis + 8 assumptions + 8 estimate-grounded findings, 1 pending adjustScore; 57.6k in / 4.0k out tokens, $0.23 (upper bound), 35 s
- ownership enforcement observed working: intake's dimension-bound finding rejected, model self-corrected
