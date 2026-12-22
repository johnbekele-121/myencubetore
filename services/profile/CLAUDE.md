# services/profile

Builder graph CRUD, profile import and extraction, tiers. Import (sensitivity filter -> fast-tier extraction -> pending facts), confirm/merge/remove, graph, coverage and agent context live here (`profile.db`, env `MYE_PROFILE_DB_PATH`).
It shares the Python process with `services/agents`: `mye_agents.server` mounts `mye_profile.app` under the same internal-token auth, so this package never authenticates on its own.

Rules that apply once it has content: run `sensitivity.filter` before any LLM extraction call, count dropped categories and never store them, never add identity attributes.

Check: `uv run ruff check services/profile && uv run pytest services/profile`
