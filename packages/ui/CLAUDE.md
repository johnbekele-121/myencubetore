# packages/ui

- Direction, tokens and primitive reference: `docs/ui/DESIGN.md`. Read it before adding a primitive.
- Every colour is a token in `tokens.css`, written once as `light-dark(light, dark)`; there is no second dark block. Components never use literal colours. Old names (`--bg`, `--panel`, `--ink`, `--muted`, `--line`, `--display`, `--body`, `--mono`) are aliases; new code uses `--canvas`, `--surface`, `--surface-2`, `--border`, `--text`, `--text-muted`, `--font-sans`.
- No business logic. `toneFor` maps a score the engine already computed to a tone; it never computes scores.
- Primitives live in `src/components/*.tsx`, re-exported from `src/index.tsx`; styles in `src/components.css` (plain CSS). Consumers import `@mye/ui/tokens.css` and `@mye/ui/components.css`.
- Icons: `Icon` wraps `lucide-react` with a curated name list. Screens never import `lucide-react`.
- Overlays (Dialog, Drawer, ConfirmDialog) use the native `<dialog>` through `ModalShell`.
- Score bars compute width in CSS (`--v`/`--max`); no score arithmetic in JS.
- Tests (Vitest + happy-dom) live in `test/`. Cover keyboard behaviour for anything interactive.
- Commands: `pnpm --filter @mye/ui lint typecheck test build`.
