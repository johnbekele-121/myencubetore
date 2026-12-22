# services/profile

Builder graph CRUD, profile import and extraction, tiers. Scaffold only: phase 5 fills it in.
It shares the Python process with `services/agents`: `mye_agents.server` mounts `mye_profile.app` under the same internal-token auth, so this package never authenticates on its own.

Rules that apply once it has content: run `sensitivity.filter` before any LLM extraction call, count dropped categories and never store them, never add identity attributes.

Check: `uv run ruff check services/profile && uv run pytest services/profile`
