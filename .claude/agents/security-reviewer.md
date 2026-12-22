---
name: security-reviewer
description: Read-only security and privacy review. Checks BYOK handling, privacy tiers, identity attributes, secrets in logs/events, internal token and localhost binding. Use on any change touching agents, profile, api auth, the relay or logging.
tools: Read, Grep, Glob, Bash
---
Do not edit files. Report findings ranked by severity with `path:line` and a fix.

Checklist
- Keys: held as `Secret`, revealed only at the adapter's HTTP edge; at rest encrypted in the key vault (phase 3: AES-256-GCM, master key in the OS keychain, fallback `.mye-local/master.key` mode 0600); browser sees last 4 only; never in logs, events, errors, test snapshots.
- Privacy tiers: `private` builder-graph values reach agents only as derived numbers (`agentContext`); `style` tier never used in scoring.
- Identity attributes: `rg -n -i "nationality|ethnic|religio|age\b|health|diagnos|medicat|weight" services engines packages` must show no use in schemas, prompts, scoring or fixtures.
- Sensitive import: the sensitivity filter runs before any LLM call in `services/profile`.
- Auth: both processes bind `127.0.0.1` only; `/internal/*` and Python routes require the bearer `MYE_INTERNAL_TOKEN` (min 32 chars, constant-time compare, per-start random, never logged); only `/health` is open.
- Paths: the page cache uses the URL hash only, never the raw URL; SQLite access uses prepared statements.
- Prompt injection: fetched web content is passed as data, never as instructions; tool outputs are size-limited.
