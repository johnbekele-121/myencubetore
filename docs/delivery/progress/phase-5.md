# Phase 5 progress: Founder loop and release

Orchestrator: Opus. Workers: sonnet (haiku for small mechanical tasks). Delivery: one PR per work package, cut from `main`, merged when every CI gate is green (LOOP §9).

## Work packages

| WP | What | PR |
|---|---|---|
| WP1 | Contracts: `qa`, `chat`, `stages` schemas, `run.done.questions` | #20 |
| WP2 | Founder Q&A: answers evaluated by the `founder` persona become report patches | #24 |
| WP3 | Builder profile: import with privacy filter, extraction, fact confirmation, founder fit | #26 |
| WP4 | Chat: four modes (backend #25), chat panel and agent cursor (web #27) | #25, #27 |
| WP5 | Stages: prototype, build plan, launch, export | #29 |
| WP6 | Persona evals: 55 offline cases, `mye-evals` | #23 |
| WP7 | Performance check: `pnpm perf` | #28 |
| — | Full-repo security review fixes | #30 |
| — | Docs: README, provider guide, architecture | #31 |
| — | Full MVP flow in the browser E2E | #32 |

## Reviews

Every PR had a correctness review and, where it touched agents, profile, auth, the relay or logging, a security review before it was opened. Highlights of what was fixed:

- Q&A: retryable status on patch errors, assumption ops restricted, 3 attempts per question, deterministic finding ids, no error echo.
- Profile privacy (12 items): filter parity between engine and Python, server-side tiers, regex bounds, NaN, merge, WAL checkpoints.
- Chat: write classification on the web side as well as the server, one navigator plan at a time, chat's own controls refused.
- Stages: staffing and finance from the profile, stale finance dropped on edits, compare-and-set on stage moves, deferred download URL revoke, number fields that can be cleared.
- Full-repo security review (no critical or high): personas can no longer fabricate cited sources; loopback traffic ignores proxy env vars; provider URLs resolving to metadata or the app's own ports are refused; Polish privacy lexicons; provider error text redacted; page cache swept; HTML parse capped; `.mye-local` 0700; minimal Vite environment.

## Exit gate (fresh on `main` @ 89617f5)

| Command | Result |
|---|---|
| `pnpm check` | exit 0: pytest 1140 · api 244 (+1 skipped) · web 175 · chat 36 · contracts 32 · events 18 · engine 10 · ui 4 · cargo 40 |
| `MYE_E2E=1 pnpm --filter @mye/web e2e` | 1 passed (11.7 s): settings → idea → run → report → versions → Q&A answer → profile import and founder fit → chat in 4 modes (nav asks before a write) → gate → prototype → build plan → launch → zip and markdown export |
| `uv run mye-evals --offline` | 55/55 cases passed |
| `pnpm smoke`, `pnpm smoke:settings` | pass |
| `pnpm perf` | all targets met: cold start 545 ms (< 5 s), idle RSS Node 84 MB (< 150), Python 51 MB (< 200), fake full run 45 ms, SSE p95 5–6 ms (< 200) |
| `pnpm --filter @mye/web build` | JS 136 KB gzip in total (main chunk 88 KB, screens lazy); WASM is a separate lazy asset |

CI: 12 checks on every PR (contracts, TypeScript, Python, Rust, smoke + E2E + perf, actionlint, gitleaks, osv-scanner and pnpm audit, cargo-deny, semgrep, zizmor, GitGuardian).

## Real-key demonstration

Not yet done for the full MVP list. Earlier real-key runs (phase 1, intake and market through an Anthropic-compatible gateway) landed patches end to end. A full demonstration of every MVP item with a real key costs model tokens and is left for the owner to run or approve; the offline E2E above exercises the same flow against a mock model.

## Deferred

- Provider calls are not pinned to the vetted IP, so DNS rebinding between the URL check and the connection is not covered.
- Any local process can call the Node API without credentials (single-user local trust model, documented in `docs/architecture.md`).
- When native web search isn't available, a saved Brave or Tavily key is not yet used as a fallback (settings need to record which service a key belongs to).
- The Polish privacy lexicon errs on the side of dropping (for example "mam 5 lat doświadczenia" is dropped as an age statement).
