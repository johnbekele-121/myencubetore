# myencubetore architecture

myencubetore takes a raw business idea through four gated stages: **due diligence → prototype → build plan → launch**. Specialist AI personas investigate the idea, grill the founder and reshape the plan. A knowledge graph of the builder grounds every recommendation in what that person can actually do.

This document is the source of truth for service boundaries, data ownership and the event protocol. Change it with an ADR (`docs/adr/`).

## Design principles

1. **Contract-first.** JSON Schemas in `packages/contracts/schemas` define every payload that crosses a service boundary. TypeScript, Python and Rust types are generated from them, never hand-written.
2. **Scale to zero.** Every runtime component is serverless and pay-per-use. Idle cost target: under $5/month plus the domain.
3. **Deterministic numbers, LLM judgment.** Agents never do arithmetic. Scores, coverage, finance, diffs and search run in Rust engines that agents call as tools. LLMs decide *what* to look at and *how* to argue it.
4. **One writer per aggregate.** Agents *propose* report patches. Only the API service validates them (through `score-engine`) and appends a new report version. Reports are append-only and every version is reproducible.
5. **Every claim is grounded.** A finding cites a source (`[n]`), references a graph node id, or is marked `estimate`. The API rejects patches that break this rule.
6. **Privacy by tier.** Builder-graph facts carry a tier: `profile` (agents may read), `private` (agents get derived values only) or `style` (planning format only, never scoring). Sensitive categories (health, faith, family, body) are dropped before extraction and never stored.
7. **Bias guards are code, not prompts.** Identity attributes are not in the agent context schema at all, so they can't leak into scoring.

## System map

```
                         CloudFront ──────────────── S3 (apps/web static build)
                             │
          ┌──────────────────┼────────────────────────────┐
          │ /v1/*            │ /v1/chat/* (stream)         │ wss: run events
   API Gateway HTTP API   Lambda Function URL         AppSync Events
   (Cognito JWT)          (chat, response streaming)  channel runs/{runId}
     │        │                 │                           ▲
 services/api  services/profile services/chat               │ publish (IAM)
   (TS)          (Python)         (TS)                      │
     │ validate      │ coverage      │ start run            │
     ▼               ▼               ▼                      │
 engines (Rust Lambda: score · graph · finance · search · sensitivity)
                                     │                      │
                                     ▼                      │
                          services/agents (Python) ─────────┘
                          Step Functions (DD waves) + persona Lambdas
                          model router → Bedrock | Anthropic API | BYOK
     DynamoDB: app table (ideas, reports, versions, runs, sessions)
               graph table (builder graph, separate KMS key)
     S3: source cache (fetched pages backing citations), exports
```

## Services

| Unit | Lang | Runtime | Owns | Exposes |
|---|---|---|---|---|
| `apps/web` | TS · React + Vite | S3 + CloudFront | UI, UI-action executor (agent cursor) | Static SPA; runs `engine-wasm` for instant search and score previews |
| `services/api` | TS · Hono | Lambda (HTTP API) | Ideas, reports, versions, Q&A answers, scenarios, stage gates, launches | `/v1/ideas/*`, `/v1/reports/*`, `/v1/launch/*` |
| `services/chat` | TS · Hono | Lambda Function URL, response streaming | Chat sessions, mode routing (chat, agent, multi, navigator, computer use) | `POST /v1/chat/turn` (SSE) |
| `services/agents` | Python | Lambda + Step Functions | Persona specs, orchestrator, tool registry, model router, BYOK decryption | Internal: `StartRun` (SFN), `RunPersona` (Lambda). Publishes run events |
| `services/profile` | Python | Lambda (HTTP API) | Builder graph, import/extraction, tiers | `/v1/profile/*` |
| `engines/*` | Rust | One arm64 Lambda (`engine-lambda`) + WASM (`engine-wasm`) | Pure functions only, no state | Invoke `{op, input}` → `{output}` |
| `infra` | TS · AWS CDK | — | All AWS resources | One stack per service, plus `core` and `edge` |

### Why these choices

- **Static SPA instead of SSR.** The UI is an authenticated dashboard with no SEO needs. A static build on S3 + CloudFront costs cents and has no cold starts.
- **AppSync Events for run streaming.** Multi-agent runs outlive any single HTTP request (Step Functions waves can take minutes). Workers publish to `runs/{runId}` and the browser subscribes. Nothing holds a connection open server-side, and services stay decoupled.
- **Function URL streaming for chat.** Quick chat answers stream token by token without going through the event bus.
- **Rust engines.** Millisecond cold starts on arm64, and the same code compiles to WASM for the browser. The navigator and score previews then run client-side with zero backend calls.
- **DynamoDB adjacency list for the graph.** A builder graph has a few hundred nodes. It's loaded whole into the graph engine, so there's no need for an always-on graph database (Neptune's minimum cost would dominate the bill). The schema maps 1:1 to Cypher, so we can move later if graphs grow (ADR-0004).
- **Step Functions for due diligence.** Waves (intake → 5 parallel researchers → strategy → challenge → committee) map directly to `Map` states, with retries, timeouts and a visual trace for free.

## Due-diligence pipeline

```
StartRun(ideaId, scenario)
  wave 0  intake                         → thesis, assumptions A1..An
  wave 1  market · customer · intel · compliance · tech   (Map, parallel)
  wave 2  bizdev · cfo                    (reads wave-1 dossiers)
  wave 3  redteam · founder-fit           (founder-fit reads the builder graph)
  wave 4  investment-committee            → verdict, gate, pivots, experiments
each persona → ReportPatch proposal → api validates (score-engine) → version N+1
```

Personas are declarative: `services/agents/personas/<id>.md` (YAML frontmatter plus a prompt body) validated against `persona.schema.json`. The frontmatter sets the wave, owned dimensions, model tier, allowed tools, output contract and eval set.

## Model routing and BYOK

`services/agents/routing.yaml` maps **tiers** to an ordered list of providers:

| Tier | Used for | Default model |
|---|---|---|
| `fast` | routing, classification, extraction pre-pass | Claude Haiku 4.5 |
| `standard` | research personas, chat answers | Claude Sonnet 5.5 |
| `deep` | red team, investment committee, synthesis | Claude Opus 5.5 |

For each call the router picks: the user's **BYOK** key if set, otherwise the first healthy provider in the list (`bedrock`, then `anthropic`). It falls back on throttling.

BYOK keys are envelope-encrypted with KMS. The encryption context is `{userId, provider}`, so a key can only be decrypted for that user. Only the agent worker role holds `kms:Decrypt`. Plaintext keys live in memory for one invocation and are never logged; the logger redacts `sk-*` patterns. Every run records tokens and cost per persona.

## Event protocol (`events.schema.json`)

Every event carries `runId`, `seq` (monotonic), `ts` and `type`:

| type | Emitted by | Payload |
|---|---|---|
| `run.started` | chat/agents | mode, agents[], scenario |
| `agent.started` / `agent.done` | agents | agentId, durationMs |
| `tool.call` / `tool.result` | agents | tool, args summary, ok, ms |
| `text.delta` | agents/chat | agentId, text |
| `ui.action` | chat (navigator, computer use) | `click` / `type` / `focus` / `navigate` on a semantic **anchor** |
| `report.patch.proposed` | agents | ReportPatch |
| `report.version.created` | api | version, diff summary |
| `run.done` / `run.error` | agents/chat | totals (tokens, cost), error |

**Anchors** are stable semantic ids shared by the web app and the agents, for example `dim:competition`, `finding:compliance:0`, `kpi:breakeven`, `qa:q4`, `source:11`, `scn:market:PL`. The navigator targets anchors, never CSS selectors. The web app maps anchors to DOM elements (`data-anchor`).

## Data model (DynamoDB)

**app table** (single-table design):

| PK | SK | Item |
|---|---|---|
| `USER#u` | `IDEA#i` | idea metadata, current stage, current version |
| `IDEA#i` | `V#000012` | full report snapshot (gzip if > 300 KB → S3 pointer) |
| `IDEA#i` | `PATCH#000012#agent` | applied patch plus rationale |
| `IDEA#i` | `RUN#r` | run status, cost |
| `RUN#r` | `EV#000123` | event log, TTL 30 days |
| `USER#u` | `CHAT#s` / `CHAT#s#T#n` | chat session and turns |
| `USER#u` | `BYOK#provider` | KMS ciphertext, last4, createdAt |

**graph table**: `PK=USER#u`, `SK=N#nodeId` (node) or `E#src#REL#dst` (edge). GSI1 `PK=USER#u#TYPE#t` for type queries. A separate KMS key and a separate IAM read path.

## Environments

| Env | Purpose | Deploy |
|---|---|---|
| `local` | `pnpm dev`: Vite, api/chat on Node, agents/profile via local runner, DynamoDB Local in Docker, in-memory event bus instead of AppSync | — |
| `dev` | shared sandbox account | on merge to `main` |
| `prod` | separate account | manual approval of a tagged release |

## Cost guardrails

These come from the builder-profile lesson: an unexpected cloud bill.

- AWS Budgets alarm at $20 and $50 per account, plus a CloudWatch anomaly alarm.
- Per-user daily token budget enforced by the router. A run aborts with `run.error{code:"budget"}`.
- Lambda reserved concurrency caps on agents (default 10) so a loop can't fan out without limit.
