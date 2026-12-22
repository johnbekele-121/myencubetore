# packages/contracts

Source of truth for every payload that crosses a service boundary.

- Edit `schemas/*.schema.json` only. Then run `pnpm gen` from the repo root and commit `gen/` in the same change.
- Never hand-edit `gen/**` (a hook blocks it). Python models come from `packages/py-kit`; Rust types from `engines/contracts-types`.
- Additive changes are safe. Renames and removals need every producer and consumer updated in the same PR.
- `src/anchors.ts` must match `ui-action.schema.json#/properties/anchor/pattern`; `test/anchors.test.ts` enforces it.
- Commands: `pnpm --filter @mye/contracts gen | typecheck | test`.
