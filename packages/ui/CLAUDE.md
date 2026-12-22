# packages/ui

- Every color is a token defined on bare `:root` and redefined in both dark blocks. Components never use literal colors.
- No business logic. `toneFor` maps a score the engine already computed to a tone; it never computes scores.
- Commands: `pnpm --filter @mye/ui typecheck`.
