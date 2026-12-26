# services/profile

Builder graph CRUD, profile import and extraction, tiers. Import (sensitivity filter -> fast-tier extraction -> pending facts), confirm/merge/remove, graph, coverage and agent context live here (`profile.db`, env `MYE_PROFILE_DB_PATH`).
It shares the Python process with `services/agents`: `mye_agents.server` mounts `mye_profile.app` under the same internal-token auth, so this package never authenticates on its own.

Rules that apply once it has content: run `sensitivity.filter` before any LLM extraction call, count dropped categories and never store them, never add identity attributes.

Check: `uv run ruff check services/profile && uv run pytest services/profile`

Clarification questions (`questions.py`, `review.py`, tables in `store.py`): after extraction one `standard`-tier review (plus deterministic duplicate checks) raises at most 30 open questions; each option stores one internal action (keep, drop, merge, retype, update, none) that never leaves the service. Model output is validated and sensitivity-filtered before use; a failed review never fails the document. With `MYE_FAKE_LLM=1` the review and free-text mapping are deterministic; `tools/mock-llm.mjs` mirrors them (keyed on the prompts' first lines in `review.py`).
