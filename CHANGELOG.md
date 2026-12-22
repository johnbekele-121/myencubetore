# Changelog

All notable changes to this project are documented here. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions follow SemVer.

## [Unreleased]

### Added
- Delivery plan from prototype to MVP in five phases (`docs/delivery/`), the orchestrator + worker-swarm delivery loop, and the `/deliver-phase` skill.
- ADR-0001: local-first, provider-agnostic runtime.
- Phase 1 (fan-out core): model-agnostic provider layer (Anthropic Messages, OpenAI-compatible Chat Completions, JSON tool-calling fallback) with env autodetection for Anthropic, OpenAI or any proxy; async router with fallback, backoff, budget and cost; async agent loop; wave orchestrator with deterministic patch landing and failure policy; `mye-pipeline` CLI with an offline `--fake` mode.
- Phase 2 (local-first platform): `pnpm dev` runs two processes on 127.0.0.1 with no Docker or cloud. Node (Hono) serves the api, a chat placeholder, an SSE run-event relay with Last-Event-ID replay and a runs proxy; Python (Starlette) runs due-diligence runs. SQLite storage, in-process Rust engines (WASM in Node via `@mye/engine`, PyO3 in Python via `mye_engine`), internal bearer token between the processes, persona ownership enforcement in the api, page cache, `pnpm smoke`, and a GitHub Actions CI workflow.
- Contracts: `runs.schema.json` (run start, status, internal event batch) and `run.done.rejected`.
- Patch ops `setThesis` and `setAssumption.text`; `run.done.failed`/`costKnown`; `agent.done.ok`/`error`.

### Removed
- All AWS code: CDK infra, engine-lambda, DynamoDB, AppSync, KMS, Lambda handlers and the AWS SDKs (see ADR-0001).

### Security
- Local server guarded against cross-site and DNS-rebinding requests; body limits and schema validation at the edge; private file modes for local data.

### Fixed
- Green baseline: vitest workspace resolution, finance-engine lifetimes, ruff.

### Removed
- Anthropic Python SDK and AWS Lambda Powertools from services/agents.
