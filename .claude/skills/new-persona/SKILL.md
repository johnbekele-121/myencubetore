---
name: new-persona
description: Add a due-diligence persona agent (spec, prompt, owned dimensions, tools, pipeline wave, evals). Use when the investigation needs a new specialist viewpoint.
---
# New persona

## Steps
1. **Check overlap**: `ls services/agents/personas/`. Each dimension has exactly one owner, so if the new persona would own an existing dimension, change the old persona's `owns` in the same change.
2. **Create** `services/agents/personas/<id>.md`:
   ```markdown
   ---
   id: <id>                 # add to PersonaId enum in packages/contracts/schemas/report.schema.json
   name: <Display Name>
   initials: XX
   color: "#RRGGBB"
   wave: 1                  # 0 intake · 1 research · 2 strategy · 3 challenge · 4 committee
   tier: standard           # fast | standard | deep
   mandate: <one sentence>
   owns: [<dimension_key>]
   reads: [intake]
   tools: [web_search, fetch_source, cite, report_read, propose_patch]
   output: dossier
   maxToolCalls: 12
   evals: <id>/
   ---
   <system prompt: role → evidence standard → grounding rule → output contract → failure modes>
   ```
3. **Contract**: adding a PersonaId is a schema change, so run the `contract-change` skill.
4. **Pipeline**: add the persona to its wave in `services/agents/pipeline_asl.json`.
5. **Evals**: at least 3 cases in `services/agents/evals/<id>/` (strong idea, weak idea, adversarial answer).
6. **Web**: add the persona colour and initials to the roster if the UI lists personas statically.
7. Run `uv run pytest services/agents -k <id>`, then `pnpm check`.

Never reference identity attributes in the prompt. Gaps become staffing actions.
