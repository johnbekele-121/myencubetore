# Changelog

All notable changes to this project are documented here. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions follow SemVer.

## [Unreleased]

### Added
- Delivery plan from prototype to MVP in five phases (`docs/delivery/`), the orchestrator + worker-swarm delivery loop, and the `/deliver-phase` skill.
- ADR-0001: local-first, provider-agnostic runtime.
- Phase 1 (fan-out core): model-agnostic provider layer (Anthropic Messages, OpenAI-compatible Chat Completions, JSON tool-calling fallback) with env autodetection for Anthropic, OpenAI or any proxy; async router with fallback, backoff, budget and cost; async agent loop; wave orchestrator with deterministic patch landing and failure policy; `mye-pipeline` CLI with an offline `--fake` mode.
- Patch ops `setThesis` and `setAssumption.text`; `run.done.failed`/`costKnown`; `agent.done.ok`/`error`.

### Fixed
- Green baseline: vitest workspace resolution, finance-engine lifetimes, ruff.

### Removed
- Anthropic Python SDK and AWS Lambda Powertools from services/agents.
