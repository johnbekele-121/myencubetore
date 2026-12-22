---
name: contract-change
description: Change a cross-service payload safely: edit JSON Schema, regenerate TS/Python/Rust types, update producers and consumers, verify no drift. Use for any change to report, patch, events, ui-action, graph, persona or engine schemas.
---
# Contract change

## Steps
1. **Locate** the schema: `packages/contracts/schemas/<name>.schema.json`.
2. **Classify** the change:
   - Additive (new optional field, new `oneOf` branch, new enum value consumers ignore): safe.
   - Breaking (rename, removal, new required field, narrowed type): write it up in `packages/contracts/CHANGELOG.md` with the migration, and update every consumer in the same PR.
3. **Edit** the schema (draft 2020-12). Keep `additionalProperties: false` on objects.
4. **Generate**: `pnpm gen`. Never edit `packages/contracts/gen/**` or `engines/contracts-types/src/gen.rs` by hand (a hook blocks it).
5. **Find usages**: `rg -n "<TypeOrField>" apps services engines packages`.
6. **Update producers first, then consumers.** Consumers must tolerate unknown event types and fields.
7. **Fixtures**: update `packages/contracts/fixtures/*.json`; the round-trip tests in all three languages read them.
8. **Verify**: `pnpm check`. CI's `contracts-drift` job fails if generated code is stale.
