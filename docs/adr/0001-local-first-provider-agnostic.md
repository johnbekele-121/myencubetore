# 0001. Local-first, provider-agnostic runtime

- Status: accepted
- Date: 2026-12-22

## Context

The original architecture (`docs/architecture.md`) targets AWS serverless: Lambda, Step Functions, DynamoDB, AppSync Events, KMS, Bedrock. The owner wants the product to run locally from a single API key for any model provider (Anthropic, OpenAI, or any proxy given a URL and key), to be fast and memory-lean, and to be coupled to no cloud or infrastructure. Facts at decision time:

- The model router speaks only the Anthropic Messages shape through the `anthropic` SDK (Bedrock via `AnthropicBedrock`). No OpenAI support, no base URL.
- Engines run only as `engine-lambda`; `engine-wasm` exists for the browser.
- The API persists to DynamoDB (in-memory locally); `pnpm dev` needs Docker for DynamoDB Local.
- Run events go through AppSync Events (local stand-in exists).
- BYOK keys are KMS-envelope-encrypted.
- No orchestrator or agent loop exists yet.

## Decision

Drop AWS entirely and make the platform a **local-first, single-user, self-hosted** app with these choices:

1. **Users:** single user first; data keeps a user id so accounts can be added later.
2. **Models:** two wire protocols, Anthropic Messages and OpenAI-compatible Chat Completions, implemented as thin adapters over one shared async `httpx` client. No vendor SDKs. Bedrock and other hosts are reached through proxies.
3. **Tool calling:** native when supported; otherwise a strict-JSON fallback with schema validation and up to 2 repair retries. "Test connection" records which mode each model uses.
4. **Settings:** owned by the Python agents service (`/v1/settings/*`): providers (protocol, base URL, key), tier → model mapping with fallbacks, concurrency, token budget, prices, search backend. Environment variables bootstrap headless use; saved settings win.
5. **Keys at rest:** AES-256-GCM in SQLite; master key in the OS keychain, falling back to `.mye-local/master.key` (`0600`). The browser only sees the last 4 characters.
6. **Runtime:** two processes. Node (api, chat, SSE event relay, static web) and Python (agents, profile). Both bind localhost and authenticate each other with a per-start random token. Python sends events to Node in ~50 ms batches.
7. **Storage:** SQLite (`.mye-local/*.db`) and gzip page cache files (`.mye-local/sources/<sha256>.txt.gz`). No Docker.
8. **Engines:** in-process. `engine-wasm` in Node, a PyO3 module (`engine-py`) in Python. `engine-lambda` is removed.
9. **Fan-out:** `asyncio` orchestrator, default 5 concurrent agents. Personas in a wave are isolated (same snapshot, no shared state). After a wave, patches are applied by the API one at a time in persona-id order with `baseVersion` rebased and duplicate sources merged. A persona failure doesn't stop the run; failure of `intake` or `ic`, or budget exhaustion, does.
10. **Streaming:** model output streams; `text.delta` events are batched (~50 ms).
11. **Search:** provider-native web search when available, then a Brave/Tavily key, else off with a warning.
12. **Cost:** optional per-model prices (defaults for common models); unknown prices show tokens and "cost unknown"; the daily token budget always applies.

## Alternatives considered

| Option                                      | Cost / month at low usage | Complexity                         | Why not                                                                     |
| ------------------------------------------- | ------------------------- | ---------------------------------- | --------------------------------------------------------------------------- |
| Keep AWS serverless, add local adapters     | ~$5 + domain              | High: two runtimes to keep working | Owner wants no infra coupling; AWS would keep leaking into the core         |
| Official vendor SDKs per provider           | $0                        | Low                                | Slow imports, more memory, three SDKs for what two protocols cover          |
| LiteLLM                                     | $0                        | Low                                | Heavy dependency, slow startup and high memory                              |
| Six local processes (one per service)       | $0                        | Medium                             | More memory, ports and startup time for no isolation benefit on one machine |
| Engine HTTP server                          | $0                        | Low                                | Extra process and a network hop for microsecond computations                |
| Shared scratchpad between parallel personas | $0                        | Medium                             | Timing-dependent, non-reproducible results                                  |

## Consequences

- Easier: running and testing locally, onboarding (one key), adding providers (one adapter), reproducible runs.
- Harder: no managed scaling or hosted multi-user story; a future hosted version needs auth and a server database (a new ADR).
- Root `CLAUDE.md` rule 7 (serverless budget) is replaced by a lean-local-runtime rule in phase 2; `docs/architecture.md` is rewritten in phase 2.
- Follow-up work is planned in `docs/delivery/` (phases 1–5).
