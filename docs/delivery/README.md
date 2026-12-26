# Delivery plan: prototype → MVP

This plan takes myencubetore from the UI prototype (`prototype/local/prototype.html`, git-ignored, reference only) and the partial monorepo to a working **local-first MVP** in five phases. Each phase ships a usable increment, passes its own exit gate, and is delivered by the same agent loop ([LOOP.md](LOOP.md)): one orchestrator on a strong model, a swarm of cheaper worker subagents.

Decisions behind this plan are recorded in [ADR-0001](../adr/0001-local-first-provider-agnostic.md).

## MVP definition

A single user clones the repo, runs one command, opens the browser, pastes **one API key** (Anthropic, OpenAI, or any OpenAI/Anthropic-compatible proxy URL + key) in Settings, and can:

1. Enter a raw idea and a scenario (launch market, funding path).
2. Watch 11 persona agents investigate it in five waves, live (agent desk: who is running, tool calls, streamed text).
3. Read a versioned, grounded report: dimension scores (computed by the Rust engines), findings with citations / graph refs / estimates, assumptions, sources, an overall score against the gate, and a diff between versions.
4. Answer the personas' grilling questions; answers become report patches.
5. Build a builder profile (import text → sensitivity filter → extracted facts → knowledge graph) that drives founder-fit and a coverage plan.
6. Chat with one persona, all personas, or the navigator (agent cursor that moves through the UI by anchors).
7. Pass the gate and move the idea through Prototype → Build plan → Launch, exporting the plan.

Non-goals for MVP: multi-user accounts, cloud deployment, computer-use mode, native Bedrock SDK (Bedrock works through a proxy), payments.

## Non-negotiables (every phase)

- **Model-agnostic.** No vendor SDK in the core. Two wire protocols (Anthropic Messages, OpenAI Chat Completions) over one shared async HTTP client. Any model works; models without native tool calling use the JSON fallback.
- **No infra coupling.** Nothing imports AWS (or any cloud) SDKs. Local storage is SQLite + files under `.mye-local/`.
- **Lean.** Two runtime processes (Node, Python), engines in-process, streaming everywhere, bounded concurrency, no Docker required.
- **Repo rules still hold** (root `CLAUDE.md`): contract-first, only `services/api` writes reports, no arithmetic outside `engines/*`, every finding grounded, privacy tiers, secrets never logged.

## Phases

| #   | Phase                                   | Ships                                                                                                                                                                                             | Depends on |
| --- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| 1   | [Fan-out core](phase-1.md)              | Green baseline. Model-agnostic provider layer, async agent loop, wave orchestrator, `mye-pipeline` CLI. A full due-diligence run from the terminal with one env key.                              | —          |
| 2   | [Local-first platform](phase-2.md)      | AWS removed. SQLite, in-process engines (PyO3 + WASM), two-process runtime, SSE run events, `pnpm dev` with no Docker. Runs started over HTTP, patches applied by the API.                        | 1          |
| 3   | [Settings, keys, search](phase-3.md)    | Settings API: providers (URL, key, protocol), test connection, tier→model mapping, limits, prices. Keychain-encrypted key vault. Web search + fetch with page cache. Budget and cost.             | 2          |
| 4   | [Web app MVP](phase-4.md)               | `apps/web`: workspace, settings, live agent desk, report tabs with gate, versions and diff, sources. Anchors. E2E smoke test.                                                                     | 3          |
| 5   | [Founder loop and release](phase-5.md)  | Q&A answers → patches, builder profile and graph, chat modes (chat, agent, multi, nav), Prototype / Build plan / Launch stages, persona evals, perf and security pass, v0.1.0 release.            | 4          |
| 6   | [Enterprise UI/UX overhaul](phase-6.md) | Design system, sidebar shell, every screen rebuilt, client state fixes, responsive and accessibility gate in the E2E.                                                                             | 5          |
| 7   | [Decision-grade diligence](phase-7.md)  | Guided idea intake, scoring rubric with confidence, weights and dealbreakers, profile clarification questions, founder fit per idea, deeper evidence, investment memo leading the report and PDF. | 6          |

Each phase doc contains: goal, scope in/out, work packages (WP) with owner subagent, model tier, owned files and acceptance criteria, the exit gate, and phase-specific loop instructions that extend [LOOP.md](LOOP.md).

## Baseline at plan time (2026-12-22)

| Check                    | State                                                                                    |
| ------------------------ | ---------------------------------------------------------------------------------------- |
| `uv run pytest`          | 15 passed                                                                                |
| `uv run ruff check`      | 18 errors (line length, import order)                                                    |
| `@mye/contracts` tests   | 3 passed                                                                                 |
| `@mye/api` tests         | crash: vitest `ERR_UNKNOWN_FILE_EXTENSION` (`resolve.conditions: ["types"]`)             |
| `@mye/events` tests      | fail: cannot resolve `@mye/contracts` entry                                              |
| `@mye/infra` tests       | 3 failed (removed in phase 2)                                                            |
| `cargo test --workspace` | `finance-engine` does not compile (lifetime error)                                       |
| Missing units            | `apps/web`, `services/chat`, `services/profile`, agent loop, orchestrator, `pipeline.py` |

Phase 1 WP0 makes everything except `infra` green before new work starts.

## How to run a phase

In Claude Code, from the repo root:

```
/deliver-phase 1
```

The skill (`.claude/skills/deliver-phase/SKILL.md`) runs the loop in [LOOP.md](LOOP.md) for that phase, tracks progress in `docs/delivery/progress/phase-N.md`, ships each work package as its own small pull request, and merges each one as soon as every CI gate (tests and security scans) is green.
