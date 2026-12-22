# Phase 2: Local-first platform

**Goal.** `pnpm dev` starts the whole platform as **two processes** (Node, Python) with no Docker and no cloud credentials. Ideas, reports, runs and events live in SQLite. Runs start over HTTP, events stream to clients over SSE, the API applies patches through an in-process score engine. All AWS code is gone.

Loop: [LOOP.md](LOOP.md). Branch: `phase-2-local-platform`. Budget: ~4M tokens.

## Scope

In: AWS removal, in-process engines, SQLite persistence, Python HTTP server, Node process merge (api + chat shell + event relay + static serving), dev runner, page cache, docs and rule updates.
Out: settings UI and key vault (phase 3), web app (phase 4), chat modes beyond a health route (phase 5).

## Target runtime

```
browser ──HTTP/SSE──► Node :4500  (Hono)
                       ├─ /v1/ideas, /v1/reports/*        services/api  (only report writer)
                       ├─ /v1/runs/:id/events  (SSE)       event relay: SQLite log + live fan-out, Last-Event-ID replay
                       ├─ /v1/chat/*  (placeholder)        services/chat
                       ├─ /internal/events  (POST, token)  ← Python batches
                       └─ /  static apps/web build (when present)
                      engine-wasm in-process (score, graph, finance, search, sensitivity)
                      SQLite .mye-local/mye.db  (better-sqlite3, WAL)

Python :4600 (Starlette + uvicorn, localhost only)
  ├─ POST /v1/runs, GET /v1/runs/:id                       services/agents orchestrator (asyncio tasks)
  ├─ /v1/profile/* (placeholder until phase 5)             services/profile
  └─ engine-py in-process (PyO3)
  → patches: HTTP to Node /v1/reports/:id/patches (internal token)
  → events:  batched POST to Node /internal/events (50 ms or on agent start/done)
```

Both bind `127.0.0.1`. `tools/dev.mjs` generates a random `MYE_INTERNAL_TOKEN` per start and passes it to both.

## Work packages

### WP0 Snapshot and deletion list (R0, orchestrator)

1. Tag `pre-aws-removal` on the phase base commit.
2. Scout (haiku): list every file and import that references AWS (`boto3`, `botocore`, `@aws-sdk`, `aws-cdk`, `aws-lambda`, `hono/aws-lambda`, `AppSync`, `Dynamo`, `KMS`, `Lambda`). Output a deletion/edit list into the progress file.

### WP1 Delete AWS (R1, mechanic haiku with exact list)

Delete: `infra/`, `.claude/agents/infra-dev.md`, `engines/engine-lambda/`, `services/api/src/lambda.ts`, `services/api/src/repo-dynamo.ts`, AppSync adapters in `packages/events` and `packages/py-kit/events.py`, `LambdaTransport`, `DynamoByokStore`, KMS code in `byok.py` (the module is replaced in phase 3; keep an in-memory store so imports hold), `tools/build-lambdas.sh`, DynamoDB step in `tools/dev.mjs`. Remove dependencies from manifests; remove workspace entries; update `Cargo.toml` members, `pnpm-workspace.yaml`, `turbo.json`.
Acceptance: the AWS grep from WP0 returns nothing outside `docs/adr/` and `CHANGELOG.md`.

### WP2 Engines in-process (R1, parallel)

| Task                    | Owner (model)                                               | Owns                                                                   | Acceptance                                                                                                                                                    |
| ----------------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2a engine-py            | `rust-engine-dev` (sonnet)                                  | `engines/engine-py/**` (new PyO3 crate, `pyproject.toml` with maturin) | `import mye_engine; mye_engine.call(op, json_str) -> json_str` for every `EngineOp`; built by `uv sync`; Rust tests + a pytest round trip                     |
| 2b engine-wasm for Node | `rust-engine-dev` (sonnet)                                  | `engines/engine-wasm/**`                                               | `wasm-pack build --target nodejs` (or `wasm-bindgen`) output consumed as a workspace package `@mye/engine`; `call(op, input)` for every op; vitest round trip |
| 2c Clients              | `python-agent-dev` + `ts-service-dev` (sonnet), after 2a/2b | `packages/py-kit/src/mye_kit/engine.py`, `services/api/src/engine.ts`  | `InProcessTransport` default in Python; `WasmEngineClient` default in Node; HTTP transports kept for tests only                                               |

### WP3 SQLite persistence (R1, `ts-service-dev`, sonnet)

Owns `services/api/src/repo-sqlite.ts`, `services/api/src/db/**`, tests. `better-sqlite3`, WAL, prepared statements, migrations table. Tables mirror the old single-table items: `ideas`, `versions` (gzip JSON blob), `patches`, `runs`, `events` (runId, seq, ts, type, json; TTL purge 30 days at startup). Implements the existing `Repo` interface; `InMemoryRepo` stays for unit tests.
Acceptance: repo contract tests run against both `InMemoryRepo` and `SqliteRepo`; optimistic concurrency on versions enforced with a unique constraint.

### WP4 Python HTTP server (R2, `python-agent-dev`, sonnet)

Owns `services/agents/src/mye_agents/server.py`, `services/agents/src/mye_agents/local.py`, `services/profile/**` (scaffold only: package, `/v1/profile/health`), tests.

- Starlette app; `POST /v1/runs {ideaId, raw, scenario, personas?}` starts the orchestrator as an asyncio task, returns `{runId}`; `GET /v1/runs/:id` status + usage; at most `MYE_MAX_RUNS` (default 2) concurrent runs.
- `NodeEventPublisher` (batched POST to `/internal/events`, flush every 50 ms, on agent start/done and on shutdown; bounded queue, drops `text.delta` first under backpressure, never drops lifecycle events).
- `HttpApiSink` from phase 1 wired with the internal token.
- `fetch_source` page cache: `.mye-local/sources/<sha256(url)>.txt.gz`, `cacheKey` = hash.
  Acceptance: server tests with Starlette `TestClient` and fake LLM; publisher batching and backpressure tests.

### WP5 Node process merge + event relay (R2, `ts-service-dev`, sonnet)

Owns `services/api/src/server.ts` (single entry), `services/api/src/relay/**`, `services/chat/**` (scaffold: package, `/v1/chat/health`), `packages/events/**`.

- One Hono app mounting api, chat, relay; `GET /v1/runs/:id/events` SSE with `id: seq`, `Last-Event-ID` replay from SQLite, heartbeat every 15 s.
- `POST /internal/events` validates token and each event against `events.schema.json`, stores, fans out.
- `POST /v1/runs` proxies to Python (so the browser talks to one origin).
- `packages/events`: browser/Node SSE subscribe client with seq reordering (reuse `reorder.ts`); remove AppSync and local-bus adapters; delete `tools/local-bus.mjs`.
  Acceptance: relay tests (replay, live, auth failure, schema reject); api tests green on SQLite.

### WP6 Dev runner (R3, orchestrator or `general-purpose` sonnet)

`tools/dev.mjs`: start Node and Python (and Vite when `apps/web` exists), generate token, create `.mye-local/`, health-wait, prefixed logs, clean shutdown. `pnpm dev` prints the URL and which provider env vars were detected (names only, never values).

### WP7 Docs and rules (R3, orchestrator)

Rewrite `docs/architecture.md` (system map, services table, data model in SQLite, event protocol over SSE, environments: local only). Root `CLAUDE.md`: replace rule 7 with **Lean local runtime** (two processes, no always-on extra services, no Docker requirement, bounded memory; justify exceptions in an ADR); update repo map and commands. Update each touched directory's `CLAUDE.md`. Remove `infra-dev` from the subagent list.

### WP8 Review (after WP7)

`reviewer` + `security-reviewer` in parallel. Focus: internal token handling, localhost binding, SSE replay correctness, SQLite concurrency, nothing AWS left, page cache path traversal (hash only, never raw URL in paths).

## Exit gate

```bash
pnpm check                                   # whole repo, infra gone
grep -rIlE "boto3|botocore|@aws-sdk|aws-cdk|AppSync|DynamoDB|hono/aws-lambda" --exclude-dir={node_modules,target,.venv,docs} . && exit 1 || true
node tools/smoke-local.mjs                   # new: starts both processes with MYE_FAKE_LLM=1,
                                             # creates an idea, starts a run, reads SSE to run.done,
                                             # asserts report version > 1, stops cleanly
```

Numbers recorded in the progress file: cold start of `pnpm dev` to healthy (target < 5 s after build), idle RSS per process (targets: Node < 150 MB, Python < 200 MB), fake run duration.

## Phase-specific loop notes

- WP1 deletion runs only after WP0's list is in the progress file and the tag exists. The mechanic gets the exact paths; anything not on the list is out of scope.
- WP2a/2b and WP3 are independent: one round of 3 workers. WP2c waits for 2a/2b.
- WP4 and WP5 agree on two seams the orchestrator writes first: the `/internal/events` request shape (`{events: RunEvent[]}`) and the `POST /v1/runs` body.
