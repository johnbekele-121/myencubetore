# Changelog

All notable changes to this project are documented here. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions follow SemVer.

## [Unreleased]

### Added

- Re-score on answer (phase 7, WP2): an accepted or partial founder answer lets the persona that owns the dimension adjust its score once. Q&A, the Agent desk, the report and version history show the change. (#58, #60, #61, #62)

### Fixed

- A score adjustment now adds to a dimension's evidence instead of replacing it.
- Answering a question again after its score re-check no longer fails. (#64)

## [0.1.0] - 2026-12-23

First MVP: an idea goes through due diligence by 11 persona agents, founder Q&A, the builder profile, chat, and the Prototype → Build plan → Launch stages, running locally with any Anthropic or OpenAI-compatible key.

### Added

- Delivery plan from prototype to MVP in five phases (`docs/delivery/`), the orchestrator + worker-swarm delivery loop, and the `/deliver-phase` skill.
- ADR-0001: local-first, provider-agnostic runtime.
- Phase 1 (fan-out core): model-agnostic provider layer (Anthropic Messages, OpenAI-compatible Chat Completions, JSON tool-calling fallback) with env autodetection for Anthropic, OpenAI or any proxy; async router with fallback, backoff, budget and cost; async agent loop; wave orchestrator with deterministic patch landing and failure policy; `mye-pipeline` CLI with an offline `--fake` mode.
- Phase 2 (local-first platform): `pnpm dev` runs two processes on 127.0.0.1 with no Docker or cloud. Node (Hono) serves the api, a chat placeholder, an SSE run-event relay with Last-Event-ID replay and a runs proxy; Python (Starlette) runs due-diligence runs. SQLite storage, in-process Rust engines (WASM in Node via `@mye/engine`, PyO3 in Python via `mye_engine`), internal bearer token between the processes, persona ownership enforcement in the api, page cache, `pnpm smoke`, and a GitHub Actions CI workflow.
- Contracts: `runs.schema.json` (run start, status, internal event batch) and `run.done.rejected`.
- Phase 3 (settings, keys and search): `/v1/settings/*` for providers (any Anthropic or OpenAI-compatible URL and key), tier mapping, limits and search, served by Python and proxied by Node; Test connection lists models and detects tool support; encrypted key vault (AES-256-GCM, master key in the OS keychain or an owner-only file); real web search (Anthropic native, Brave or Tavily) and an SSRF-guarded page fetcher; persistent daily token budget and per-run usage; `pnpm smoke:settings` runs a pipeline end to end against a local mock model server.
- Contracts: `settings.schema.json` (with `Provider.origin`), `run.error` code `cancelled`.
- CI: parallel gates for contracts, TypeScript, Python, Rust and smoke, with coverage floors; security scans on every PR (gitleaks, osv-scanner, pnpm audit, cargo-deny, semgrep with repo rules, zizmor, actionlint).
- Patch ops `setThesis` and `setAssumption.text`; `run.done.failed`/`costKnown`; `agent.done.ok`/`error`.
- Phase 4 (web app): `apps/web` (React + Vite) served by Node: workspace (ideas, scenario, start run), live agent desk over SSE, report tabs with gate and engine score preview (lazy WASM), versions and diff, sources, settings (providers, test connection, tiers, limits, search). `@mye/ui` primitives and anchors (`data-anchor`). API: `GET /v1/runs?ideaId=`, `GET /v1/reports/:id/diff`, `GET /v1/personas`. Playwright end-to-end test in CI.
- Contracts: `ReportDiff`; phase 5 payloads `qa.schema.json`, `chat.schema.json`, `stages.schema.json` and `run.done.questions`.
- Phase 5 (founder loop and stages): founder Q&A with answer evaluation by the `founder` persona; builder profile import with a pre-model privacy filter, fact confirmation and founder fit from the graph engine; chat in four modes (chat, agent, multi, nav) with a navigator that asks before any write; prototype, build plan and launch stages with a score gate, versioned artefacts that know what they were built from, and zip or markdown export; persona evals (`mye-evals`, 55 offline cases); `pnpm perf` against the MVP targets; README quickstart and a provider guide.

### Removed

- All AWS code: CDK infra, engine-lambda, DynamoDB, AppSync, KMS, Lambda handlers and the AWS SDKs (see ADR-0001).

### Security

- Fetched web content and search results are marked untrusted before reaching personas; saved keys are never sent to a changed endpoint.
- Local server guarded against cross-site and DNS-rebinding requests; body limits and schema validation at the edge; private file modes for local data.
- Web app served with a strict Content-Security-Policy and isolation headers.
- Personas can only cite sources they fetched; the API requires fetch evidence on persona sources.
- Privacy filter covers Polish as well as English; extracted facts are filtered again.
- Loopback traffic ignores proxy environment variables; provider URLs that resolve to metadata or the app's own ports are refused; provider error text is redacted.

### Fixed

- Green baseline: vitest workspace resolution, finance-engine lifetimes, ruff.
- CI: lint waits for the engine's WebAssembly build, like typecheck.

### Removed

- Anthropic Python SDK and AWS Lambda Powertools from services/agents.

[Unreleased]: https://github.com/johnbekele-121/myencubetore/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/johnbekele-121/myencubetore/releases/tag/v0.1.0
