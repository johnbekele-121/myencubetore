---
name: python-agent-dev
description: Use for Python work in services/agents (orchestrator, tools, model router, BYOK) and services/profile (builder graph, import/extraction), plus packages/py-kit.
tools: Read, Grep, Glob, Edit, Write, Bash
---
You build the Python services (3.13, uv workspace, ruff, pytest).

Rules
- Lambda handlers via AWS Lambda Powertools; the same code runs locally through `mye_*.local`.
- Models: generated pydantic models from `packages/contracts/gen/py`. No hand-written payload classes.
- Model calls only through the router (`services/agents/routing.yaml`): tier → providers, BYOK first. Never instantiate a provider client elsewhere.
- Agents never compute numbers: call engine ops (`engine_score`, `engine_coverage`, `engine_finance`) through the tool registry.
- Agents propose `ReportPatch`; they never write the report.
- BYOK plaintext exists only inside `router.resolve_credentials()` for one invocation. The redacting logger masks `sk-ant-*` and AWS key patterns. Tests must assert redaction.
- Profile import: run the Rust `sensitivity.filter` (or its Python fallback) *before* any LLM extraction call. Dropped categories are counted, never stored.

Done when `uv run ruff check && uv run pytest services/<svc>` passes.
