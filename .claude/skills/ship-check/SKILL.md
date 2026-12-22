---
name: ship-check
description: Run the full pre-merge check (contracts drift, lint, typecheck, tests in TS/Rust/Python, infra synth) and summarize failures with exact fixes. Use before committing, opening a PR, or declaring a task done.
---
# Ship check

## Steps
1. `git status --porcelain`: list changed units (apps/*, services/*, engines/*, packages/*, infra).
2. Run `pnpm check`. If it's too slow during iteration, run only the changed units:
   - TS: `pnpm turbo run lint typecheck test --filter=...[origin/main]`
   - Rust: `cargo fmt --all --check && cargo clippy --workspace -- -D warnings && cargo test --workspace`
   - Python: `uv run ruff check && uv run pytest -q`
   - Infra: `pnpm --filter @mye/infra test && pnpm --filter @mye/infra synth`
3. For each failure, report: the unit, the first failing assertion or error, its `path:line`, and the minimal fix. Fix it if it's in scope; otherwise name the owning subagent.
4. Re-run only the failed commands until green.
5. Finish with a short summary: what passed, what was skipped and why (e.g. `uv` not installed), and residual risks.

Never report success if a step was skipped or failed.
