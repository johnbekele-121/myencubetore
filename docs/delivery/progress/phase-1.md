# Phase 1 progress: Fan-out core

Branch `phase-1-fan-out-core`. Orchestrator: Opus. Workers: sonnet; mechanics: haiku.

## Baseline (2026-12-22, before WP0)
- pytest 15 passed · ruff 18 errors · contracts 3 passed · api crash (vitest resolve) · events fail (resolve) · infra 3 failed (out of scope) · cargo: finance-engine compile error

## Rounds
- [x] R0 WP0a ruff clean (haiku) · WP0b TS test resolution (sonnet) · WP0c finance-engine lifetimes (sonnet) → all green
- [x] R1 WP1 contracts (contract-steward, sonnet) · WP2 interfaces (orchestrator)
  - note: Rust contract types are hand-written in `engines/contracts-types/src/lib.rs` (no gen.rs); WP7a adds the new ops there
- [ ] R2A WP3a+4a http/config/router · WP3b anthropic · WP3c openai-compat · WP3d json shim · WP4b async tools + fakes
- [ ] R2B WP7a score-engine ops · WP7b api ops
- [ ] R3 WP5a agent loop · WP5b report view + sinks
- [ ] R4 WP6a orchestrator · WP6b CLI
- [ ] WP8 review (reviewer + security-reviewer)
- [ ] Exit gate
