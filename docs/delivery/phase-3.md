# Phase 3: Settings, keys and search

**Goal.** Everything a user needs to point the platform at their own models is configurable at runtime through a settings API: providers (protocol, base URL, key), test connection with capability detection, tier → model mapping with fallbacks, concurrency, daily token budget, per-model prices and a search provider. Keys are encrypted at rest with a master key held in the OS keychain. Research personas get real web search and page fetching.

Loop: [LOOP.md](LOOP.md). Branch: `phase-3-settings`. Budget: ~3M tokens.

## Scope

In: settings contract, key vault, settings API in Python, router hot-reload from settings, capability probing, search backends, fetch + readable-text extraction, SQLite-backed budget and cost.
Out: settings _screen_ (phase 4 builds it on this API).

## Work packages

### WP1 Contract (R1, `contract-steward`, sonnet)

New `settings.schema.json`:

- `Provider {id, name, protocol: anthropic|openai, baseUrl, keyLast4?, hasKey, headers?: {name: string}, models: ModelInfo[], toolMode: auto|native|json, status?: {ok, checkedAt, error?}}`
- `ModelInfo {id, label?, tools: native|json|unknown, streaming: boolean, priceIn?, priceOut?}` (USD per million tokens)
- `TierMap {fast|standard|deep: {providerId, model, fallbacks: [{providerId, model}]}}`
- `Limits {maxConcurrency 1..20 (default 5), dailyTokenBudget ≥0, maxRuns 1..5}`
- `Search {backend: native|brave|tavily|off, keyLast4?, hasKey}`
- Write payloads accept `apiKey` (write-only, never echoed). Read payloads never contain keys.
  Regenerate; py-kit mirror; contract tests including "no key field in read payloads".

### WP2 Key vault (R2, `python-agent-dev`, sonnet)

Owns `services/agents/src/mye_agents/vault.py` (replaces `byok.py`), tests.

- AES-256-GCM per secret, random 96-bit nonce, AAD = `"<userId>:<secretName>"`.
- Master key: `keyring` (service `myencubetore`, name `master-key`); if no backend, `.mye-local/master.key` created `0600`; refuse to start if the file is group/world readable.
- Stored in SQLite `secrets` table via the Python side's own SQLite file `.mye-local/agents.db` (agents own settings; ADR-0001).
- `last4` only for display; plaintext exists only inside `resolve()` for the duration of a call.
  Acceptance: round-trip, wrong-AAD failure, permission check, `repr`/logging redaction tests.

### WP3 Settings API + router reload (R2, `python-agent-dev`, sonnet)

Owns `services/agents/src/mye_agents/settings/**`, router wiring, tests.

- `GET/PUT /v1/settings`, `POST/PUT/DELETE /v1/settings/providers/:id`, `POST /v1/settings/providers/:id/test`, `PUT /v1/settings/tiers`, `PUT /v1/settings/limits`, `PUT /v1/settings/search`. Node proxies `/v1/settings/*` to Python (one origin for the browser).
- Precedence: saved settings > environment autodetect (phase 1) > defaults. A fresh install with only `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` works without saving anything.
- **Test connection:** `GET {baseUrl}/models` (both protocols) → model list; probe the chosen model with a 1-tool request; record `tools: native|json`, `streaming`; timeouts 10 s; errors summarised without echoing headers or keys.
- Router rebuilds provider instances on settings change (no restart). Shared HTTP client reused.
- Default prices pre-filled for common Anthropic and OpenAI models from `routing.yaml`; unknown models show tokens and "cost unknown".

### WP4 Search and fetch (R2, `python-agent-dev`, sonnet)

Owns `services/agents/src/mye_agents/search/**`, `tools/builtin.py` (search/fetch handlers only), tests.

- Backends: `native` (Anthropic server-side `web_search` tool when the selected provider speaks Anthropic and supports it; OpenAI-protocol native search where the provider exposes it), `brave`, `tavily`, `off`. Order: native → configured key → off with a startup warning and `estimate`-only research.
- Native search results are converted into fetchable `Source` candidates so `cite` still requires a verbatim quote.
- `fetch_source`: httpx with size cap (2 MB), content-type allowlist (html, text, pdf→text optional), timeout 15 s, robots-agnostic but polite (one request per host at a time, UA `myencubetore/0.x`), readable-text extraction (lightweight: `selectolax` or stdlib `html.parser`, no headless browser), gzip page cache from phase 2.
- SSRF guard: block private, loopback and link-local addresses after DNS resolution.

### WP5 Budget and cost (R3, `python-agent-dev`, sonnet)

Daily token counter per user in `agents.db` (atomic upsert), enforced by the router; per-run and per-persona usage persisted with the run; `run.done` always carries `costUsd` (required by the contract) plus a new optional `costKnown: boolean`, which is `false` when any model in the run has no price. Add `costKnown` to `run.done` in WP1 (additive).

### WP6 Review

`security-reviewer` leads (vault, SSRF, key redaction, settings payloads), `reviewer` in parallel.

## Exit gate

```bash
pnpm check
uv run pytest services/agents -q -k "vault or settings or search or fetch or budget"
node tools/smoke-local.mjs --settings     # saves a fake provider via the API, tests connection
                                          # against a local mock server, runs a pipeline with it
```

Manual check recorded in the progress file (only if a key is available): add an OpenAI-compatible proxy in settings → test connection lists models → run intake+market on it.

## Phase-specific loop notes

- WP2, WP3, WP4 run in parallel after WP1; the orchestrator first writes the `SettingsStore` and `SecretVault` protocols that WP3 and WP4 consume.
- Any change to the router's public API is made by the WP3 worker only; WP4 consumes it.
