# services/agents

Python (Starlette on 127.0.0.1:4600). Persona specs, wave orchestrator, agent loop, tools, model adapters, settings, key vault, search and fetch, token budget.

## Layout

| Path                          | What                                                                                                        |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `src/mye_agents/llm/`         | Provider adapters (Anthropic Messages, OpenAI-compatible), JSON tool shim, router (tiers, fallback, budget) |
| `src/mye_agents/settings/`    | Settings service (saved > env > defaults), lazy vault-backed secrets, Test connection probe                 |
| `src/mye_agents/vault.py`     | AES-256-GCM secret store; master key in the OS keychain or `.mye-local/master.key`                          |
| `src/mye_agents/search/`      | Search backends (native, Brave, Tavily, off) and the SSRF-guarded fetcher                                   |
| `src/mye_agents/agents_db.py` | `.mye-local/agents.db` (settings, secrets, budget, run usage)                                               |
| `src/mye_agents/server.py`    | HTTP routes: runs, settings, health                                                                         |
| `src/mye_agents/tools/`       | Tool registry and built-ins; `score_rules.py` pre-validates persona score ops and holds the rationale guard |
| `src/mye_agents/rescore.py`   | Re-score after a founder answer: `POST /internal/answers/rescore`, one bounded persona turn, one `adjustScore` or none |
| `personas/`                   | Persona specs (`persona-designer` owns these); the loader appends each owned dimension's rubric            |

## Rules

- No vendor SDKs: adapters speak HTTP through `httpx`.
- Plaintext keys only inside `vault.resolve(...)` or `Secret.reveal()`, for one request; never in logs, events, errors or test fixtures. Test credentials are obvious low-entropy fakes (`sk-test-0000000000000000`).
- Web content (fetched pages, search snippets) reaches a model only inside the untrusted-content wrapper.
- Blocking work (keychain, HTML parsing) runs in `asyncio.to_thread`.
- Scoring model 2: persona scores are integers 1-10 with `rationale`, `evidenceIds` and `wouldChange`; findings cited as evidence carry explicit ids `f-<persona>-<slug>`. Verdict, confidence and weights come from `engine_score` op `assess`, never from agent code or prompts. Rubrics come from `mye_kit.rubrics` (`MYE_RUBRICS_DIR`).
- Re-score runs (`rescore.py`): tier `standard`, 4 tool calls, 1500 output tokens, tools `report_read`, `engine_score`, `propose_patch`; `propose_patch` accepts exactly one `adjustScore` on the run's dimension citing a finding the answers added, by at most one point when every answer is partial (the API refuses more as well). The answer, question, finding and previous-rationale texts are untrusted (wrapped); the answer and question are never logged. Which findings an answer added and whether it was partial are read from the report (`finding.answer`, set by the API only), never from the request: its `findingIds` only narrow the choice. With no such finding the run ends `validation` (run.error `reason: no_finding`) before any model call. `report_read` returns the report inside the untrusted wrapper in these runs. A patch the guard accepted is applied even when the closing turn then fails; a cancelled run applies nothing. Doubles: `rescore_step` in `fakes.py` and `tools/mock-llm.mjs` (keyed on the instruction's first line).
- Tests use fakes and `httpx.MockTransport`; no network, no real keychain.

## Check

```bash
uv run pytest services/agents -q && uv run ruff check services/agents
```
