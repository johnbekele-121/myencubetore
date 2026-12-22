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
- [ ] R4 WP6a orchestrator · WP6b CLI
- [ ] WP8 review (reviewer + security-reviewer)
- [ ] Exit gate
