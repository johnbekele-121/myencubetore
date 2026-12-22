# myencubetore

An AI incubator that runs on your own machine. You describe a startup idea; eleven persona agents investigate it in five waves and build a versioned, grounded report; you answer their questions, add your builder profile, chat with them, and move a passing idea through Prototype, Build plan and Launch.

Bring one API key: Anthropic, OpenAI, or any Anthropic- or OpenAI-compatible endpoint (OpenRouter, LiteLLM, vLLM, Ollama, LM Studio, Azure, a Bedrock proxy, …). No cloud account, no Docker.

## Quickstart

Requirements: Node ≥ 22.11 with pnpm, Python with [uv](https://docs.astral.sh/uv/), and Rust via rustup (the toolchain in `rust-toolchain.toml` is picked up automatically).

```bash
git clone <this repo> && cd myencubetore
pnpm install && uv sync --all-packages      # also builds the Python engine module
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.130 --locked
pnpm build:wasm                             # engines for Node and the browser
pnpm dev                                    # http://127.0.0.1:5173
```

Open the app, go to **Settings**, add a provider (protocol, base URL, API key), press **Test connection**, and map the fast / standard / deep tiers to models. Then create an idea on the workspace and start a run.

No key yet? `MYE_FAKE_LLM=1 pnpm dev` runs everything against an offline fake model.

## What you can do

1. **Idea and scenario.** Enter a raw idea, a launch market and a funding path.
2. **Due diligence, live.** Eleven personas run in five waves (intake → five researchers in parallel → bizdev and cfo → red team and founder → investment committee). The agent desk shows who is running, their tool calls and streamed text.
3. **Grounded report.** Dimension scores computed by the Rust engines, findings with citations, graph references or estimates, assumptions, sources, an overall score against the gate, and a diff between versions.
4. **Q&A.** Personas ask you grilling questions with a 4-point rubric; your answers are judged by the asking persona and become report patches.
5. **Builder profile.** Paste notes or an export; a sensitivity filter drops personal categories before anything is stored or sent to a model; confirmed facts form a knowledge graph that drives founder fit and the coverage plan.
6. **Chat.** Ask one persona, ask all of them, or let the navigator move the agent cursor through the UI (anything that writes asks you first).
7. **Stages.** Pass the gate and generate a prototype spec, a build plan (staffing from your coverage plan, finance from the finance engine), and export a launch bundle as zip or markdown.

## How it runs

Two local processes, both bound to 127.0.0.1:

| Process            | Port | What                                                                                           |
| ------------------ | ---- | ---------------------------------------------------------------------------------------------- |
| Node (Hono)        | 4500 | API (the only writer of reports), chat, SSE run events, serves the built web app               |
| Python (Starlette) | 4600 | persona agents and orchestrator, model router, settings and key vault, search, builder profile |

In development Vite serves the web app on 5173 with hot reload. Data lives in SQLite files under `.mye-local/`. Saved API keys are encrypted (AES-256-GCM) with a master key in the OS keychain, or in an owner-only file on machines without one. Details: [docs/architecture.md](docs/architecture.md).

## Providers

See [docs/guide/providers.md](docs/guide/providers.md) for Anthropic, OpenAI, proxies, local models and environment-variable setup.

## Development

```bash
pnpm check              # everything CI runs: contract drift, lint, typecheck, tests (TS, Rust, Python)
pnpm smoke              # full local platform end to end with the fake model
pnpm smoke:settings     # settings → provider → run against a local mock model
MYE_E2E=1 pnpm --filter @mye/web e2e   # Playwright MVP flow (build the web app first)
uv run mye-evals --offline             # persona evals, scripted model
uv run mye-pipeline "an idea in at least ten characters" --fake   # one run from the terminal
```

Contracts are JSON Schema in `packages/contracts/schemas`; `pnpm gen` regenerates the types. Repo rules for contributors and agents are in [CLAUDE.md](CLAUDE.md); the delivery plan is in [docs/delivery](docs/delivery/README.md).
