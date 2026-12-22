---
name: new-service
description: Scaffold a new service module (TS or Python) in the monorepo with routes, tests, CLAUDE.md and CI coverage, mounted in the Node or Python process. Use when a new bounded context needs its own module.
---
# New service

First confirm a new service is justified: it owns data or a lifecycle no existing service owns. It is a module inside one of the two processes (Node or Python), never a new process; a new process needs an ADR (rule 7). If unsure, ask the `architect` subagent.

## Steps
1. **Name** it `services/<name>` (kebab-case). Package name `@mye/<name>` (TS) or `mye-<name>` with module `mye_<name>` (Python).
2. **Scaffold**
   - TS: copy the layout of `services/api` (`src/app.ts` exporting a `createXApp()` Hono app that `services/api/src/server.ts` mounts, `test/`, `package.json` scripts `dev build lint typecheck test`, `tsconfig.json` extending `../../tsconfig.base.json`). Add the path to `pnpm-workspace.yaml`.
   - Python: copy `services/profile` (`pyproject.toml`, `src/mye_<name>/server.py` (Starlette routes) that `mye_agents.local` mounts, `tests/`). Add it to `[tool.uv.workspace].members` in the root `pyproject.toml`.
3. **Contracts**: any payload it accepts or emits goes in `packages/contracts/schemas` first (skill `contract-change`).
4. **CLAUDE.md** in the service: purpose (one line), owned data (SQLite tables or files), endpoints and events, local command, done-check command.
5. **Storage**: new tables go in an appended entry in `services/api/src/db/migrations.ts`; files go under `.mye-local/`.
6. **Dev loop**: confirm `pnpm dev` serves the new routes (mount point in `server.ts` or the Python app); no new port.
7. **Docs**: add a row to the Services table in `docs/architecture.md` and to the repo map in the root `CLAUDE.md`.
8. Run `pnpm check`.
