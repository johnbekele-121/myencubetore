# Phase 5: Founder loop and release

**Goal.** Close the MVP loop: the founder answers persona questions and the report updates; the builder profile and knowledge graph drive founder-fit and the coverage plan; chat works in four modes; an idea that passes the gate moves through Prototype, Build plan and Launch with an exported plan. Then harden, measure and tag **v0.1.0**.

Loop: [LOOP.md](LOOP.md). Branch: `phase-5-founder-loop`. Budget: ~5M tokens.

## Scope

In: Q&A, `services/profile` (import, sensitivity filter, extraction, graph, tiers), chat modes `chat` · `agent` · `multi` · `nav`, stage screens, persona evals, performance and security pass, release.
Out: computer-use mode, multi-user, cloud deploy, payments.

## Work packages

### WP1 Contracts (R1, `contract-steward`, sonnet)

Additive: `Question {id, by, dimension, question, why, rubric[4], status: open|answered|accepted|rejected}` and answer verdict payload; chat turn request/response (`mode: chat|agent|multi|nav`, `personaIds?`, `message`, SSE event mapping); stage artefacts (`PrototypeSpec`, `BuildPlan`, `LaunchBundle`) minimal schemas.

### WP2 Q&A loop (R2, `python-agent-dev` + `ts-service-dev`, sonnet)

- Questions from `ask_founder` persisted per idea (api owns them; agents propose via the run bundle).
- `POST /v1/ideas/:id/answers` → Python answer evaluator (the asking persona, fast tier) scores the answer against the 4-check rubric and proposes a patch (findings with `founderInput: true`, assumption status) → API applies.
- UI: Q&A tab active (questions grouped by persona, answer box, verdict, "Show in report").

### WP3 Builder profile (R2, `python-agent-dev`, sonnet; UI by `web-dev`)

- `services/profile`: import pasted text or an export file; **`sensitivity.filter` runs first** (rule 5, privacy): sensitive categories are dropped and only counted; extraction (fast tier) → facts with tier (`profile`, `private`, `style`) → graph nodes/edges in SQLite (`profile.db`), confirm/remove facts, merge.
- Agent context: `graph_query` returns profile-tier nodes and derived numbers for private-tier values only; `engine_coverage` drives founder-fit and the coverage plan.
- UI: Builder profile, Knowledge graph (lightweight force layout, no heavy graph lib), Coverage plan, Agent context tabs.
- Tests assert no identity attribute (nationality, age, health, religion, family, appearance) can enter a schema, prompt, log or fixture.

### WP4 Chat modes (R2, `ts-service-dev` + `python-agent-dev`, sonnet)

- `chat`: single answer, standard tier, report as context.
- `agent`: one persona with its tools ("Ask <persona>"), auto-pick persona by intent (fast tier).
- `multi`: fan-out to selected or auto-routed personas using the phase-1 orchestrator (one wave, isolation, patches applied in order) — "Ask all".
- `nav`: navigator plans `ui.action` steps on anchors; web executes them with the agent cursor, `requiresConfirm` for anything that writes.
- Streaming over SSE through Node; chat sessions in SQLite.

### WP5 Stages (R3, `web-dev` + `python-agent-dev`, sonnet)

- Prototype: feature list and screens spec generated from the report (deep tier), editable.
- Build plan: phases, stack, staffing from the coverage plan, finance from `engine_finance`.
- Launch: export a repository scaffold + plan as a zip / markdown bundle. (Creating a GitHub repo from the app is post-MVP.)
- Stage gates enforced by the API (`/v1/ideas/:id/stage`).

### WP6 Evals (R3, `persona-designer`, sonnet)

`services/agents/evals/<persona>.yaml` for all 11 personas: scripted-model cases (offline, CI) checking tool discipline, grounding, owned-dimension ops; `mye-evals` runner; optional live mode with `MYE_SMOKE_KEY` reporting a scorecard per provider/model.

### WP7 Hardening (R4)

| Task        | Owner (model)                | Acceptance                                                                                                                                       |
| ----------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Performance | `test-engineer` (sonnet)     | recorded: cold start < 5 s, idle RSS Node < 150 MB / Python < 200 MB, fake full run < 10 s, SSE latency p95 < 200 ms locally; fixes for any miss |
| Security    | `security-reviewer` (sonnet) | full-repo review: vault, settings, SSRF, XSS, internal token, privacy tiers, logs; findings fixed or recorded                                    |
| Docs        | orchestrator                 | `README.md` quickstart (clone → `pnpm install && uv sync` → `pnpm dev` → add key), architecture current, user guide for providers/proxies        |

### WP8 Release (R5, orchestrator)

`CHANGELOG.md` → `0.1.0`, tag `v0.1.0`, GitHub release via MCP with notes and the MVP acceptance checklist.

## Exit gate (= MVP acceptance)

```bash
pnpm check
MYE_E2E=1 pnpm --filter @mye/web e2e          # extended: settings → idea → run → Q&A answer → profile import
                                              # → founder-fit updates → chat in 4 modes → gate → stages → export
uv run mye-evals --offline                     # all personas pass
```

Plus every item in the MVP definition (docs/delivery/README.md) demonstrated once with a real key and recorded in the progress file.

## Phase-specific loop notes

- WP2, WP3, WP4 are independent after WP1: one round of up to 5 workers (split UI work to `web-dev` in a second sub-round).
- Privacy work in WP3 gets a dedicated `security-reviewer` pass before integration, not only at the end.
