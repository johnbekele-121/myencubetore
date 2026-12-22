# Phase 1: Fan-out core

**Goal.** From a terminal, with one environment variable holding an API key for any provider, run the full due-diligence pipeline: 11 personas in 5 waves, wave 1 in parallel, streamed progress, and a bundle of proposed report patches. No AWS, no vendor SDKs, no network in tests.

**Ships:** green baseline · model-agnostic provider layer · async agent loop · wave orchestrator · `mye-pipeline` CLI.

Loop: [LOOP.md](LOOP.md). Branch: `phase-1-fan-out-core`. Budget: ~3M tokens across all agents.

## Scope

In:

- Repair the red baseline (everything except `infra/`, which phase 2 deletes).
- Additive contract changes the pipeline needs (below).
- `services/agents`: `llm/` provider layer, router rewrite, async tools, agent loop, orchestrator, report read-model, patch sinks, CLI, tests.
- `engines/score-engine` + `services/api`: support the new patch ops.

Out (later phases): SQLite, HTTP server for agents, settings UI and key vault (phase 3), real web search and fetch backends (phase 3; phase 1 keeps the existing `Search`/`Fetcher` ports and fakes), AWS deletion (phase 2), web app (phase 4).

## Design (decided in ADR-0001)

```
services/agents/src/mye_agents/
  llm/
    types.py          neutral messages, blocks, tool specs, stream events, usage, capabilities
    provider.py       Provider protocol, ProviderError, ThrottleError(retry_after)
    http.py           one shared httpx.AsyncClient (pooled, timeouts), SSE line parser
    anthropic.py      Anthropic Messages adapter (streaming, tools, cache_control on system+tools)
    openai_compat.py  OpenAI Chat Completions adapter (streaming, tool_calls deltas, usage)
    json_tools.py     JSON tool-calling shim for models without native tools (≤2 repair retries)
    config.py         ProviderConfig + from_env() autodetection
  router.py           async: tier → [(provider, model)], throttle fallback + backoff, budget, cost
  agent.py            AgentLoop: one persona → AgentResult (patches, questions, dossier, usage)
  orchestrator.py     Pipeline: waves, semaphore, isolation, ordered patch apply, failure policy
  report_view.py      read-model: base report + proposed data ops of earlier waves (no arithmetic)
  sinks.py            PatchSink protocol; BundleSink (CLI), HttpApiSink (services/api)
  dimensions.yaml     default dimension catalog for the v1 skeleton report
  pipeline.py         `mye-pipeline` CLI entry point
```

Key behaviours:

- **Providers.** `protocol: anthropic | openai`, `base_url`, `api_key`, per-tier model ids, `tool_mode: auto | native | json`. Env autodetect, first match wins per provider: `ANTHROPIC_API_KEY` (+ optional `ANTHROPIC_BASE_URL`), `OPENAI_API_KEY` (+ optional `OPENAI_BASE_URL`), generic proxy `MYE_LLM_BASE_URL` + `MYE_LLM_API_KEY` + `MYE_LLM_PROTOCOL` + `MYE_LLM_MODEL_FAST|STANDARD|DEEP` (or `MYE_LLM_MODEL` for all tiers). Default model ids per provider live in `routing.yaml`.
- **Streaming.** Adapters yield `TextDelta`, `ToolCall` (complete), `Done(usage, stop_reason)`. The agent loop batches text into `text.delta` events every 50 ms or 400 chars.
- **Tools** become `async def handler(ctx, args)`. Tool errors return `is_error` results; the loop continues. `maxToolCalls` from the persona spec is enforced.
- **Waves** from `personas.waves()`. All personas of a wave start from the same `ReportView` snapshot (isolation). Concurrency: `asyncio.Semaphore(MYE_MAX_CONCURRENCY or 5)`.
- **Patch apply.** After a wave, patches are applied in persona-id order; each patch's `baseVersion` is set to the sink's current version just before apply; duplicate sources (same URL) are merged and finding source ids remapped. The sink is the only thing that "applies"; with `BundleSink` nothing is written to a report, patches go to the output bundle and the read-model.
- **Failure policy.** Persona failure → `agent.done{ok:false,error}` and continue. Stop the run (`run.error`) if `intake` or `ic` fails, or on `BudgetExceeded`. `run.done.failed` lists failed persona ids.
- **v1 skeleton.** The pipeline builds report v1: `thesis` = raw idea, dimensions from `dimensions.yaml` (owner, label, weight; neutral prior score 5.0), empty findings/assumptions/sources. With `HttpApiSink` it is posted to `POST /v1/reports/:ideaId/versions`.

## Work packages

Rounds: R0 → R1 → R2 → R3 → R4. Everything in a round runs in parallel.

### WP0 Baseline repair (R0)

| Task             | Owner (model)                      | Owns                                                                                                             | Acceptance                                                                                                              |
| ---------------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 0a Ruff clean    | mechanic `general-purpose` (haiku) | `packages/py-kit/**`, `services/agents/src/**` (formatting only)                                                 | `uv run ruff check` → 0 errors; migrate `tool.uv.dev-dependencies` → `[dependency-groups] dev` in root `pyproject.toml` |
| 0b TS tests run  | `ts-service-dev` (sonnet)          | `services/api/vitest.config.ts`, `packages/events/vitest.config.ts`, `packages/*/package.json` exports if needed | `pnpm --filter @mye/api test` and `pnpm --filter @mye/events test` pass                                                 |
| 0c Rust compiles | `rust-engine-dev` (sonnet)         | `engines/**`                                                                                                     | `cargo test --workspace` passes, `cargo clippy --workspace -- -D warnings` clean                                        |

### WP1 Contracts (R1, serial, `contract-steward`, sonnet)

Additive only:

1. `events.schema.json`: `run.done` gains optional `failed: string[]`; `agent.done` gains optional `ok: boolean`, `error: string`.
2. `patch.schema.json`: new op `setThesis {thesis: string ≥10}`; `setAssumption` gains optional `text` (create when the id is new: text required by the applier; update text otherwise).
3. Regenerate (`pnpm gen`), update `packages/py-kit/src/mye_kit/contracts.py` mirror, contract tests for the new shapes.
   Gate: `pnpm --filter @mye/contracts test && uv run pytest packages/py-kit -q`.

### WP2 Interfaces (R1, orchestrator)

Write `llm/types.py`, `llm/provider.py`, `sinks.py` protocols, `AgentResult`/`RunResult` dataclasses, stub modules, and failing acceptance tests in `services/agents/tests/` for WP3–WP6.

### WP3 Provider layer (R2, parallel)

| Task                         | Owner (model)               | Owns                                                                       | Acceptance                                                                                                                                                                                                                                    |
| ---------------------------- | --------------------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 3a http + SSE + config       | `python-agent-dev` (sonnet) | `llm/http.py`, `llm/config.py`, `routing.yaml`, `tests/test_llm_config.py` | env autodetect for all 3 env styles; keys held as `SecretStr`-like wrapper whose `repr` is masked; one shared client; SSE parser handles multi-line `data:`, comments, `[DONE]`                                                               |
| 3b Anthropic adapter         | `python-agent-dev` (sonnet) | `llm/anthropic.py`, `tests/test_llm_anthropic.py`                          | maps neutral ↔ Messages API incl. tool_use/tool_result, streaming text and `input_json_delta`, usage, 429/529 → `ThrottleError` with `retry-after`, `cache_control` on system + last tool; tested with `httpx.MockTransport` recorded streams |
| 3c OpenAI-compatible adapter | `python-agent-dev` (sonnet) | `llm/openai_compat.py`, `tests/test_llm_openai.py`                         | maps neutral ↔ Chat Completions incl. `tool_calls` delta accumulation by index, `tool` role results, `stream_options.include_usage`, 429 → `ThrottleError`; works without usage in stream                                                     |
| 3d JSON tool shim            | `python-agent-dev` (sonnet) | `llm/json_tools.py`, `tests/test_llm_json_tools.py`                        | wraps any Provider; tool catalog in system prompt; parses `{"tool_calls":[{"name","input"}]}` or `{"final":"..."}` (tolerates code fences); validates args with jsonschema; ≤2 repair turns, then `ProviderError`                             |

### WP4 Router + async tools (R2, parallel with WP3)

| Task           | Owner (model)               | Owns                                          | Acceptance                                                                                                                                                                                                                                                                       |
| -------------- | --------------------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 4a Router      | `python-agent-dev` (sonnet) | `router.py`, `tests/test_router.py`           | async `stream()`/`complete()`; candidates per tier in config order; on `ThrottleError` exponential backoff with jitter (cap 3 tries per provider) then next provider; budget check before call; usage + optional price → `CallRecord`; no vendor SDK import; `byok.py` untouched |
| 4b Async tools | `python-agent-dev` (sonnet) | `tools/**`, `fakes.py`, `tests/test_tools.py` | handlers async; `run_tool` async; fakes async; existing tool tests (if any) still pass; `cite` quote check unchanged                                                                                                                                                             |

### WP5 Agent loop + read-model + sinks (R3)

| Task                  | Owner (model)               | Owns                                                                                                | Acceptance                                                                                                                                                                                                                                                                                                                                      |
| --------------------- | --------------------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 5a Agent loop         | `python-agent-dev` (sonnet) | `agent.py`, `tests/test_agent.py`                                                                   | system = persona prompt (shared part cached), user = idea + scenario + dossiers of `reads:` personas; loop until end_turn or `maxToolCalls`; parallel tool calls in one turn run concurrently; events `agent.started`, `tool.call`, `tool.result`, batched `text.delta`, `agent.done`; returns patches, questions, final text as dossier, usage |
| 5b Read-model + sinks | `python-agent-dev` (sonnet) | `report_view.py`, `sinks.py`, `dimensions.yaml`, `tests/test_report_view.py`, `tests/test_sinks.py` | `ReportView.apply_data_ops` handles addFinding/removeFinding/setAssumption/addSource/setScenario/setThesis and ignores score ops (recorded as pending); `BundleSink` writes `run.json`; `HttpApiSink` posts v1 and patches to services/api with retries on 409 by refreshing base version; source dedup + id remap                              |

### WP6 Orchestrator + CLI (R4)

| Task            | Owner (model)               | Owns                                            | Acceptance                                                                                                                                                                                                                                                                                       |
| --------------- | --------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 6a Orchestrator | `python-agent-dev` (sonnet) | `orchestrator.py`, `tests/test_orchestrator.py` | waves in order; wave-1 personas overlap in time (asserted with fake latency); concurrency cap respected; isolation (wave personas see the same snapshot); patches applied in persona-id order; failure policy incl. intake/ic stop and budget stop; `run.started`/`run.done{failed,tokens,cost}` |
| 6b CLI          | `python-agent-dev` (sonnet) | `pipeline.py`, `tests/test_pipeline_cli.py`     | `mye-pipeline "idea" --market PL --funding bootstrapped [--out run.json] [--api URL] [--fake]`; live one-line-per-event progress; exits non-zero on `run.error`; `--fake` runs fully offline with scripted models                                                                                |

### WP7 Patch-op consumers (R2, parallel)

| Task            | Owner (model)              | Owns                                                            | Acceptance                                                                             |
| --------------- | -------------------------- | --------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 7a Score engine | `rust-engine-dev` (sonnet) | `engines/score-engine/**`, `engines/contracts-types/src/lib.rs` | `score.applyPatch` handles `setThesis` and `setAssumption.text` (create/update); tests |
| 7b API          | `ts-service-dev` (sonnet)  | `services/api/src/**`, `services/api/test/**`                   | grounding check and fixtures accept new ops; tests                                     |

### WP8 Review (after WP6)

`reviewer` + `security-reviewer` (sonnet) in parallel on the phase diff. Focus: key redaction (API keys never in events, logs, `repr`, test snapshots), no arithmetic in agent code, no vendor SDK imports, contract drift.

## Exit gate

All run fresh by the orchestrator:

```bash
pnpm gen && git diff --exit-code -- packages/contracts/gen engines/contracts-types/src
uv run ruff check
uv run --all-packages pytest -q
pnpm --filter @mye/contracts test && pnpm --filter @mye/api test && pnpm --filter @mye/events test
cargo fmt --all --check && cargo clippy --workspace -- -D warnings && cargo test --workspace
uv run mye-pipeline "Surplus restaurant food sold to night-shift workers" --market PL --funding bootstrapped --fake --out .mye-local/run.json
grep -rE "import (anthropic|openai|boto3)|from (anthropic|openai|boto3)" services/agents/src && exit 1 || true
```

Plus, only if `MYE_SMOKE_KEY` is set: one real run on the fast tier with `--personas intake,market`.

Acceptance numbers: the fake run emits events for all 11 personas, wave 1 overlaps, `run.done` present, bundle contains ≥1 patch per persona that ran.

## Phase-specific loop notes

- R2 is the widest round (3a–3d, 4a, 4b, 7a, 7b = 8 tasks): run it as two sub-rounds of ≤5 workers, provider tasks first.
- 3a–3d share `llm/types.py`; only the orchestrator edits it. Workers that need a new field ask in their report.
- `pyproject.toml` dependency edits (add `httpx`, `jsonschema`; drop `anthropic` and `aws-lambda-powertools` from agents) are done by the orchestrator after R2.
