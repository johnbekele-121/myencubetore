---
name: add-engine-op
description: Add a deterministic computation as a Rust engine op exposed to Node (WASM), Python (PyO3) and agent tools. Use whenever an agent or service needs a number, score, diff or search instead of computing it in a prompt or in TS/Python.
---
# Add an engine op

## Steps
1. **Name** it `<area>.<verb>` (e.g. `finance.runway`). Add it to the `op` enum in `packages/contracts/schemas/engine.schema.json`, define its input and output under `$defs`, and run `pnpm gen`.
2. **Implement** in the owning crate (`engines/<area>-engine/src/`), pure: no I/O, clock or randomness. Errors via `thiserror`.
3. **Test** in the crate: golden numbers (from `prototype/local` behaviour where one exists) and invariants (ranges, monotonicity).
4. **Expose**:
   - `engines/engine-core` dispatch: add a match arm. WASM (`engine-wasm`) and PyO3 (`engine-py`) both go through it, so no per-adapter change is needed.
   - `packages/engine/src/index.ts`: add a typed wrapper if Node or the web app calls it. Rebuild with `bash tools/build-wasm.sh`; `uv sync --all-packages` rebuilds the PyO3 module.
5. **Agent tool**: register it in `services/agents/src/mye_agents/tools/engine.py` (name, JSON schema of args, which personas may use it via frontmatter `tools`).
6. **Verify**: `cargo fmt --all --check && cargo clippy --workspace -- -D warnings && cargo test --workspace`, then `uv run pytest services/agents -k engine`.
