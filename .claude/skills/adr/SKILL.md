---
name: adr
description: Record an architecture decision in docs/adr. Use when choosing between technologies, changing a service boundary, data ownership, a cost profile, or a security model.
---
# Architecture decision record

## Steps
1. Next number: `ls docs/adr | sort | tail -1` (e.g. 0009).
2. Create `docs/adr/NNNN-kebab-title.md`:
   ```markdown
   # NNNN. Title
   - Status: proposed | accepted | superseded by NNNN
   - Date: YYYY-MM-DD

   ## Context
   The forces at play: constraints, costs, risks. Facts, not opinions.

   ## Decision
   What we do, in one paragraph.

   ## Alternatives considered
   | Option | Cost / month at low usage | Complexity | Why not |

   ## Consequences
   What gets easier, what gets harder, follow-up work and its owner.
   ```
3. If accepted and it changes boundaries, update `docs/architecture.md` and the repo map in `CLAUDE.md`.
4. When superseding, edit the old ADR's Status line only.
