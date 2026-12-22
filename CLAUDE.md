# myencubetore: agent guide

An AI incubator. Idea → due diligence (persona agents) → prototype → build plan → launch.
Read `docs/architecture.md` before changing any service boundary. Each directory below has its own `CLAUDE.md` with local rules.

## Repo map

| Path | Lang | What lives here |
|---|---|---|
| `apps/web` | TS, React + Vite | SPA, agent-cursor executor, anchors (`data-anchor`) |
| `services/api` | TS, Hono | Ideas, reports, versions, patch apply (the only report writer), Q&A, stages and export |
| `services/chat` | TS, Hono | Chat sessions and turns (SSE), modes: chat · agent · multi · nav |
| `services/agents` | Python | Persona specs, orchestrator, tools, model adapters, settings, key vault, search, answers, chat, stage generators, evals |
| `services/profile` | Python | Builder graph, import with privacy filter and extraction, tiers, founder fit |
| `engines/*` | Rust | Pure engines (score, graph, finance, search, sensitivity), `engine-core` dispatch, `engine-wasm` (Node/browser), `engine-py` (PyO3 for Python) |
| `packages/contracts` | JSON Schema | Source of truth for every cross-service payload. Generates TS, Python and Rust types |
| `packages/engine` | TS | `@mye/engine`: WASM engines for Node and the browser |
| `packages/events` | TS | Run-event SSE client with `seq` reordering |
| `packages/py-kit` | Python | Shared Python: event publisher, logging with redaction, generated models |
| `packages/ui` | TS | Design tokens and primitives |
| `prototype/local` | HTML | Git-ignored UI reference. Contains personal data: never copy its seed data into tracked files |

## Commands

```bash
pnpm install && uv sync --all-packages   # once; also builds the PyO3 module (mye_engine)
bash tools/build-wasm.sh         # WASM engines; needs rustup toolchain from rust-toolchain.toml with wasm32-unknown-unknown,
                                 # and: cargo install wasm-bindgen-cli --version 0.2.130 --locked
pnpm gen                         # regenerate types from packages/contracts/schemas
pnpm dev                         # two processes on 127.0.0.1: Node :4500 (api, chat, SSE relay, web) + Python :4600 (agents, profile)
pnpm check                       # everything CI runs: gen drift, lint, typecheck, tests (TS, Rust, Python)
cargo test -p graph-engine       # one Rust crate
uv run pytest services/agents    # one Python service
pnpm --filter @mye/api test      # one TS service
```

## Rules

1. **Contract-first.** Changing a payload means: edit the schema in `packages/contracts/schemas` → `pnpm gen` → update producers and consumers in the same PR. Never hand-edit `**/gen/**` or `engines/contracts-types/src/gen.rs`; a hook blocks it.
2. **Only `services/api` writes reports.** Everything else proposes a `ReportPatch`.
3. **No arithmetic in prompts or agent code.** Scores, coverage, finance and diffs go through `engines/*`. If an engine op is missing, add it in Rust with tests first.
4. **Grounding.** Every finding has `grounding`: `cited` (source ids), `graph` (node ids) or `estimate` (with a method). The API rejects anything else.
5. **Privacy.** Never add identity attributes (nationality, age, health, religion, family, appearance) to a schema, prompt, log or test fixture. Builder-graph `private` tier values reach agents only as derived numbers.
6. **Secrets.** BYOK keys and `.env` never appear in logs, test snapshots or events. Use the redacting logger in `py-kit` / `packages/events`.
7. **Lean local runtime.** Two processes (Node, Python), both bound to 127.0.0.1. No Docker, no cloud services, no always-on extras. Bounded memory and queues. Justify any exception in an ADR.
8. **Done means `pnpm check` passes**, or the narrower per-package command listed in that package's `CLAUDE.md`.
9. **Commits.** Conventional Commits (`feat(agents): …`). No AI co-author or attribution lines.

## Subagents (.claude/agents)

`architect` (ADRs, boundaries; read-only) · `contract-steward` (schemas + codegen) · `ts-service-dev` · `python-agent-dev` · `rust-engine-dev` · `web-dev` · `persona-designer` (persona specs + evals) · `test-engineer` · `reviewer` · `security-reviewer`.
Delegate by directory: the subagent that owns a path makes changes there.
