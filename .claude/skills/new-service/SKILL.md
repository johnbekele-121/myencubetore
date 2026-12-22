---
name: new-service
description: Scaffold a new deployable service (TS or Python) in the monorepo with handler, local runner, tests, CLAUDE.md, CDK stack and CI coverage. Use when a new bounded context needs its own Lambda.
---
# New service

First confirm a new service is justified: it owns data or a lifecycle no existing service owns. If unsure, ask the `architect` subagent for an ADR.

## Steps
1. **Name** it `services/<name>` (kebab-case). Package name `@mye/<name>` (TS) or `mye-<name>` with module `mye_<name>` (Python).
2. **Scaffold**
   - TS: copy the layout of `services/api` (`src/app.ts` Hono app, `src/index.ts` Lambda handler, `src/local.ts` dev server, `test/`, `package.json` scripts `dev build lint typecheck test`, `tsconfig.json` extending `../../tsconfig.base.json`). Add the path to `pnpm-workspace.yaml`.
   - Python: copy `services/profile` (`pyproject.toml`, `src/mye_<name>/lambda_handler.py`, `src/mye_<name>/local.py`, `tests/`). Add it to `[tool.uv.workspace].members` in the root `pyproject.toml`.
3. **Contracts**: any payload it accepts or emits goes in `packages/contracts/schemas` first (skill `contract-change`).
4. **CLAUDE.md** in the service: purpose (one line), owned data (DynamoDB key patterns), endpoints and events, local command, done-check command.
5. **Infra**: add `infra/lib/<name>-stack.ts` using `fn()` from `lambda-defaults.ts`, resource-scoped grants, and wire it in `infra/bin/app.ts`. Add an asset entry in `infra/lib/config.ts`, the build step in `tools/build-lambdas.sh`, and assertions in `infra/test/stacks.test.ts`.
6. **Dev loop**: add a `run(...)` line in `tools/dev.mjs`.
7. **Docs**: add a row to the Services table in `docs/architecture.md` and to the repo map in the root `CLAUDE.md`.
8. Run `pnpm check`.
