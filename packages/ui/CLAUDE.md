# packages/ui

- Every color is a token defined on bare `:root` and redefined in both dark blocks. Components never use literal colors.
- No business logic. `toneFor` maps a score the engine already computed to a tone; it never computes scores.
- Primitives live in `src/components/*.tsx` and are re-exported from `src/index.tsx`; styles in `src/components.css` (plain CSS, no CSS-in-JS). Consumers import `@mye/ui/tokens.css` and `@mye/ui/components.css`.
- Score bars compute width in CSS (`--v`/`--max`); no score arithmetic in JS.
- Tests (Vitest + jsdom 26) live in `test/`. Cover keyboard behavior for anything interactive.
- Commands: `pnpm --filter @mye/ui lint typecheck test build`.
