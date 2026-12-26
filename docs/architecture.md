# myencubetore architecture

myencubetore takes a raw business idea through four gated stages: **due diligence → prototype → build plan → launch**. Specialist AI personas investigate the idea, grill the founder and reshape the plan. A knowledge graph of the builder grounds every recommendation in what that person can actually do.

This is the source of truth for service boundaries, data ownership and the event protocol. Change it with an ADR (`docs/adr/`). The platform is local-first, single-user and provider-agnostic; the reasoning and rejected options are in [ADR-0001](adr/0001-local-first-provider-agnostic.md). The earlier cloud design was removed there.

## Design principles

1. **Contract-first.** JSON Schemas in `packages/contracts/schemas` define every payload that crosses a service boundary. TypeScript, Python and Rust types are generated, never hand-written.
2. **Lean local runtime.** Two processes, both on `127.0.0.1`. No Docker, no cloud services, bounded memory and queues.
3. **Deterministic numbers, LLM judgment.** Agents never do arithmetic. Scores, coverage, finance, diffs and search run in Rust engines. LLMs decide *what* to look at and *how* to argue it.
4. **One writer per aggregate.** Personas *propose* report patches. Only `services/api` validates and appends a new report version. Versions are append-only and reproducible.
5. **Every claim is grounded.** A finding cites sources, references graph node ids, or is marked `estimate` with a method. The API rejects anything else.
6. **Privacy by tier.** Builder-graph facts are `profile` (agents may read), `private` (agents get derived numbers only) or `style` (planning format only, never scoring). Sensitive categories are dropped before extraction and never stored.
7. **Bias guards are code, not prompts.** Identity attributes are not in the agent context schema at all.

## System map

```
 browser (apps/web)
    │  http://127.0.0.1:4500
    ▼
 Node process :4500  (Hono: services/api + services/chat + relay)
    │  static apps/web/dist · /v1/ideas|reports|questions|stages|... · /v1/chat
    │  GET /v1/runs/:id/events  (SSE)      POST /internal/events  ◄── bearer token
    │  /v1/runs|settings|profile ─ proxy, adds token ─►┐               ▲
    │  SQLite .mye-local/mye.db               ▼                         │ batched events (~50 ms)
    │  @mye/engine (WASM)           Python process :4600 (Starlette: services/agents + services/profile)
    │                                  orchestrator · personas · tools · model adapters
    │                                  answers · chat turns · stage generators · builder graph
    │  ◄── report patches (HTTP, token) ──┘   mye_engine (PyO3)   page cache .mye-local/sources/
                                          │
                                          ▼  HTTPS
                              Anthropic Messages / OpenAI-compatible endpoints
```

Both processes bind `127.0.0.1` and authenticate each other with `MYE_INTERNAL_TOKEN`, a random token generated per start by `tools/dev.mjs` (at least 32 characters, constant-time compare). The browser only ever talks to Node.

## Services

| Module | Lang | Process | Responsibility | Owns |
|---|---|---|---|---|
| `apps/web` | TS · React + Vite | static, served by Node | UI, UI-action executor (agent cursor), anchors; uses `@mye/engine` for previews | nothing persistent |
| `services/api` | TS · Hono | Node :4500 | Ideas, reports, versions, patch validation and apply, `/internal/events` ingest, SSE relay, run proxy, static files | SQLite DB (`ideas`, `versions`, `patches`, `runs`, `events`) |
| `services/chat` | TS · Hono | Node :4500 (mounted) | Chat sessions and turns in four modes (chat, agent, multi, nav). Stores messages, forwards each turn to Python, streams it as a run | `chat_sessions`, `chat_turns`, `chat_messages` |
| `services/agents` | Python | Python :4600 | Persona specs, orchestrator, tool registry, model adapters, run control (`/v1/runs`), settings and vault, answer evaluation, chat turns, stage generators, evals | `.mye-local/agents.db`, `.mye-local/sources/` (gzip pages) |
| `services/profile` | Python | Python :4600 (mounted) | Builder graph: import with a pre-model privacy filter, extraction, fact confirmation, tiers, founder fit through the graph engine | `.mye-local/profile.db` |
| `engines/*` | Rust | in-process in both | Pure functions: score, graph, finance, search, sensitivity | nothing |
| `packages/engine` | TS | Node | `@mye/engine`: WASM build of `engine-wasm`, typed `applyPatch` / `overall` | nothing |
| `engines/engine-py` | Rust + PyO3 | Python | `mye_engine` extension module, wrapped by `mye_kit.engine` | nothing |

`tools/dev.mjs` (`pnpm dev`) starts both processes (and Vite once `apps/web` exists), creates `.mye-local/`, waits for health and prints prefixed logs. `pnpm dev` also prints which provider env vars it detected (names only). In development (`pnpm dev`) a third process, the Vite dev server on `127.0.0.1:5173`, serves the web app with hot reload and proxies `/v1` to Node; `pnpm start` and production-like runs serve the built app from Node, so the runtime stays two processes.

## Data model (SQLite)

One file, `.mye-local/mye.db`, opened by Node only (`better-sqlite3`, WAL, prepared statements, an append-only migrations table in `services/api/src/db/migrations.ts`). Python never opens it; it goes through the API.

| Table | Contents |
|---|---|
| `ideas` | `(user_id, id)` key, raw text, stage, current version. Every row carries a user id so accounts can be added later |
| `versions` | `(idea_id, version)` key, gzip JSON report snapshot, diff summary |
| `patches` | applied patch plus author, one per version |
| `runs` | run status, scenario, tokens and cost totals |
| `events` | `(run_id, seq)` key, ts, type, JSON. Purged after 30 days at startup |
| `questions` | founder questions from a run, status, answer, attempts (at most 3 evaluations each) |
| `chat_sessions`, `chat_turns`, `chat_messages` | chat history per idea; a turn's id is the run id it streams on |
| `stage_artifacts` | prototype specs and build plans, versioned, with the prototype and report versions they were built from |

Optimistic concurrency on versions is a unique `(idea_id, version)` constraint: a stale `baseVersion` loses with a conflict. `InMemoryRepo` implements the same `Repo` interface for unit tests; both pass one contract test suite.

Python owns a second file, `.mye-local/agents.db` (`services/agents/src/mye_agents/agents_db.py`, WAL, `secure_delete`, owner-only mode). Node never opens it.

| Table | Contents |
|---|---|
| `settings` | saved providers (no keys), tier map, limits, search choice, per user |
| `secrets` | AES-256-GCM blobs for provider keys and secret headers, plus vault metadata (which backend holds the master key, a key-check value) |
| `budget` | daily token counter with atomic reservations |
| `run_usage` | tokens and cost per run and persona |

The builder profile lives in `.mye-local/profile.db` (`services/profile`, owner-only, `secure_delete`): `facts`, `nodes`, `edges`, `import_log` (counts only) and `meta`.

Files: fetched pages are cached as `.mye-local/sources/<sha256(normalised url)>.txt.gz`. The raw URL never appears in a path; pages are truncated at a byte cap. Citations point at the hash (`cacheKey`).

## Report write path

```
persona (Python) ─ ReportPatch ─► POST /v1/reports/:ideaId/patches  (Bearer internal token)
                                    │ 1. caller is internal, or a founder (see below)
                                    │ 2. grounding check (cited | graph | estimate)
                                    │ 3. ownership check
                                    │ 4. baseVersion check
                                    │ 5. @mye/engine applyPatch (Rust score engine)
                                    ▼
                         append version N+1, store patch, emit report.version.created
```

Only `services/api` writes reports. Internal callers (Python) are recognised by the bearer token and may name the acting user with `x-mye-user`; without a valid token every caller is the single local user.

Ownership rules (`services/api/src/ownership.ts`), pure and unit-tested:

- A persona owns dimensions (`services/agents/dimensions.yaml`). `setScore`, `adjustScore` and `addFinding` with a dimension require the author to own it.
- `addFinding` must name the author as the finding's persona; `removeFinding` only removes the author's own findings.
- Only `intake` sets the thesis or assumption text. No persona changes the scenario.
- A founder edits prose and statuses. A founder cannot `adjustScore`, and `setScore` only with `manual: true` (an explicit override).

## Event protocol (`events.schema.json`)

Every event carries `runId`, `seq` (monotonic per run), `ts` and `type`.

| type | Emitted by | Payload |
|---|---|---|
| `run.started` | agents/chat | mode, agents[], scenario |
| `agent.started` / `agent.done` | agents | agentId, durationMs |
| `tool.call` / `tool.result` | agents | tool, args summary, ok, ms |
| `text.delta` | agents/chat | agentId, text |
| `ui.action` | chat (navigator, computer use) | `click` / `type` / `focus` / `navigate` on a semantic **anchor** |
| `report.patch.proposed` | agents | ReportPatch |
| `report.version.created` | api | version, diff summary |
| `run.done` / `run.error` | agents/chat | totals (tokens, cost), error |

Flow:

1. The Python `NodeEventPublisher` stamps `seq` per run, redacts secrets, queues events and flushes a batch to `POST /internal/events` every ~50 ms and on agent start, agent done and shutdown. The queue is bounded: under backpressure `text.delta` is dropped first; lifecycle events are never dropped.
2. Node checks the bearer token, validates each event against `events.schema.json`, stores it in `events` and fans it out to live subscribers.
3. The browser opens `GET /v1/runs/:id/events` (SSE). Each message has `id: <seq>`. On reconnect the browser sends `Last-Event-ID` and Node replays everything after it from SQLite, then continues live. A heartbeat goes out every 15 s.
4. `packages/events` reorders by `seq` on the client and ignores unknown types.

**Anchors** are stable semantic ids shared by the web app and the agents, such as `dim:competition`, `finding:compliance:0`, `kpi:breakeven`, `qa:q4`, `source:11`, `scn:market:PL`. The navigator targets anchors, never CSS selectors; the web app maps them to `data-anchor`.

## Engines

Pure Rust crates (no I/O, clock or randomness), one dispatch envelope `{op, input}` → `{ok, output | error}` defined by `engine.schema.json`. `engine-core` dispatches ops to the engine crates. There is no engine server.

- Node: `engine-wasm` compiled to WASM, loaded as `@mye/engine` (`tools/build-wasm.sh`, wasm-bindgen CLI pinned to the `Cargo.lock` version).
- Python: `engines/engine-py` builds the `mye_engine` PyO3 module (`uv sync --all-packages`), called in-process by `mye_kit.engine`.
- Browser: the same WASM for previews (`--target web`).

No arithmetic outside `engines/*`: not in prompts, agents, the API or the web app. Cost display arithmetic from token prices is the one display-only exception and never touches report data.

## Scoring model

Decision record: `docs/adr/0002-scoring-model.md`. New reports carry `scoringModel: 2`; a report without it is model 1 and keeps its stored overall and verdict.

- **Rubrics.** One JSON file per dimension in `packages/contracts/rubrics`, five bands from 1–2 to 9–10 with observable criteria. `pnpm gen` bundles them; the persona loader appends the rubric of each owned dimension to that persona's prompt, and the web shows the same text.
- **Persona scores.** An integer 1–10 through `setScore` with a rationale, the ids of findings on that dimension that justify it, and what would change it. Thin evidence lowers confidence, never the score. The agents tool checks these rules before proposing; the engine enforces them when the API applies the patch.
- **Assessment.** The engine op `score.assess` returns the overall (weighted by the funding lens), a confidence level per dimension and overall (distinct cited sources, accepted founder answers, profile findings), dealbreakers (a core dimension at 3 or lower with at least medium confidence) and the verdict: `go`, `conditional`, `no-go`, `needs-evidence` or `incomplete`. Weights, thresholds and the verdict table live in `engines/score-engine` only.
- **Storage and display.** The API stores the assessment in each version's summary, computes it on read for older versions, and renders it in the PDF and markdown. The web shows it as the decision block on the Report and recomputes a preview in the browser (same WASM) when the founder edits a score.
- **Founder answers.** The API stamps `finding.answer` on findings that come from an accepted or partial answer, always on the question's own dimension; a patch that carries the stamp is refused.

## Model providers

Two wire protocols, both thin adapters over one shared async `httpx` client, no vendor SDKs: Anthropic Messages and OpenAI-compatible Chat Completions. Bedrock and other hosts are reached through a proxy given a base URL and key.

- The router resolves a tier (`fast`, `standard`, `deep`) to a provider and model, with fallbacks. `Router.reconfigure` swaps the provider set atomically when settings change; in-flight calls keep their snapshot.
- Tool calling is native where supported, else a strict-JSON fallback with schema validation and up to 2 repair retries.
- Keys are held in `Secret` objects, never logged; the redacting logger masks them. The browser sees only the last 4 characters of keys of 12 characters or more.
- A daily token budget always applies, with reservations taken before each call. Prices are optional per model; unknown prices show tokens and "cost unknown".

## Settings and keys

The Python process owns settings (`mye_agents/settings/`); Node proxies `/v1/settings/*` with the same validation and error bodies (400 unparsable JSON, 422 schema violations, 409 conflicts, 503 vault unavailable).

- **Precedence:** saved settings, then environment autodetection (`llm/config.py`), then defaults. Environment and saved providers are merged; a saved provider with the same id overrides the environment one. Each provider in the read model has `origin` `saved` or `env`; environment providers are read-only.
- **Vault** (`vault.py`): AES-256-GCM per secret with the user and secret name as associated data and a version byte. The master key lives in the OS keychain, or in `.mye-local/master.key` (created atomically, mode 0600) when no keychain exists. The chosen backend is recorded, and the vault refuses to start rather than silently create a second master key.
- **Moving a key:** changing a provider's URL or protocol requires the key to be entered again, so a saved key is never sent to a new endpoint.
- **Test connection** lists models and detects tool support (native, JSON fallback, or unknown) within 18 s. It runs from the local machine, so it can reach local model servers and LAN proxies; link-local and cloud metadata addresses are blocked.

## Web search and fetch

`mye_agents/search/` picks one backend per run: the provider's native web search (Anthropic), else a Brave or Tavily key from settings, else off with a startup warning (findings are then estimates only).

- `fetch_source` resolves the host, refuses private, loopback, link-local and metadata addresses, connects to the vetted IP with the right Host and SNI, and allows ports 80 and 443 only. Bodies are streamed with byte caps (raw and decoded), HTML is parsed off the event loop, and pages are cached for 7 days.
- Fetched text and search snippets reach personas only inside an untrusted-content wrapper, the same convention as dossiers from earlier waves; instructions inside are data.
- Native search usage is charged to the same token budget as model calls.
- Personas cannot invent sources: `addSource` is not offered to the model, sources land only through `cite` after a `fetch_source`, and the API requires fetch evidence (`cacheKey`) on persona sources.

## Due-diligence pipeline and fan-out

```
POST /v1/runs {ideaId, raw, scenario, personas?}
  wave 0  intake                         → thesis, assumptions A1..An
  wave 1  market · customer · intel · compliance · tech   (parallel)
  wave 2  bizdev · cfo                    (reads wave-1 dossiers)
  wave 3  redteam · founder               (founder reads the builder graph)
  wave 4  ic (investment committee)      → verdict, gate, pivots, experiments
```

Personas are declarative: `services/agents/personas/<id>.md` (YAML frontmatter plus prompt body) validated against `persona.schema.json`; the frontmatter sets wave, owned dimensions, tier, allowed tools, output contract and eval set.

The orchestrator is an `asyncio` pipeline in the Python process:

- A run starts as an asyncio task and returns `{runId}`; at most `MYE_MAX_RUNS` (default 2) run at once. `GET /v1/runs/:id` returns status and usage; `/cancel` stops it.
- Within a wave, agents run concurrently, default 5 at a time. They are isolated: same report snapshot, no shared state, so results do not depend on timing.
- After the wave, patches are applied by the API one at a time in persona-id order, `baseVersion` rebased and duplicate sources merged. Each persona proposes; the API decides.
- Failure policy: one persona failing does not stop the run. Failure of `intake` or `ic`, or token budget exhaustion, ends it with `run.error`.

## Founder Q&A

A run's personas raise questions for the founder (`run.done.questions`); the API stores them per idea. The founder answers in the Q&A screen; Node sends the answer to Python (`answers.py`), where the `founder` persona evaluates it as untrusted data and proposes a patch. The API accepts only `addFinding` and `setAssumption` from that path, applies it through the normal write path, and allows at most 3 evaluations per question.

## Builder profile and founder fit

Pasted text (CV, notes) goes through the sensitivity filter before any model sees it: a sentence is dropped when the Rust `sensitivity.filter` op or the Python rules match it (English and Polish). Dropped text is never stored or logged; only per-category counts are. The extraction model proposes facts; the filter runs again on each fact; the founder confirms or removes them. Agents see only `profile`-tier facts (capabilities), never `private` values, which reach planning only as derived numbers through `finance.plan`. Founder fit and coverage come from the graph engine.

## Chat

`POST /v1/chat/turns` stores the user message, starts a turn and returns its id (sessions are listed at `GET /v1/chat/sessions`); the turn streams on `/v1/runs/:id/events` like any run. Modes:

- **chat** answers from a digest of the current report (no graph data).
- **agent** runs one persona with its tools; **multi** runs a small wave of personas. Both only propose patches; chat never writes the report.
- **nav** plans `ui.action` steps on registered anchors. Steps that change data are flagged by the server and again by the web app (`apps/web/src/anchors/writes.ts`, mirrored in `chat.py`), and the user confirms each one. Chat's own controls are never driven by the navigator.

## Stages

`dd → prototype → plan → launch`, moved with a compare-and-set on the idea's stage. Leaving due diligence needs the gate: the engine's verdict must be `go` (see Scoring model; for reports from before model 2 that is an overall at or above the threshold, default 6.5). Python generates the prototype spec and the build plan (staffing and finance from the builder profile, numbers through the engine); the API validates and stores them as versioned artefacts with their basis, and marks them stale when a newer prototype or report exists. Launch exports a zip or markdown bundle built by the API.

## Local trust model

The platform is single-user and local. Both processes bind `127.0.0.1`; the Node guard checks Host, Origin and `Sec-Fetch-Site`, so browsers on other sites cannot call it. Any process running as a local user can call the API without credentials, as with other local developer tools; do not run it on a shared machine you don't trust. Internal routes need the per-start token. Loopback traffic between the processes ignores proxy environment variables.

## Performance

`pnpm perf` measures cold start, idle memory, a full offline run and SSE latency against the MVP targets; CI runs it without failing the build. Last results: cold start about 0.6 s, idle RSS about 80 MB (Node) and 45 MB (Python), full offline run under 0.1 s, SSE p95 about 6 ms.

## Environments

Local only: `pnpm dev` on the developer machine, `.mye-local/` for all state (git-ignored). There is no dev or prod deployment. A hosted multi-user version would need auth and a server database and would get its own ADR.
