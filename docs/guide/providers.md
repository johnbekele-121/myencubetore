# Providers and models

myencubetore speaks two wire protocols over one HTTP client: **Anthropic Messages** and **OpenAI-compatible Chat Completions**. Anything that offers one of them works. There are no vendor SDKs in the core.

## Set it up in the app (recommended)

Settings → **Providers** → Add:

| Field    | Example                                                                                                                        |
| -------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Protocol | `anthropic` or `openai`                                                                                                        |
| Base URL | `https://api.anthropic.com`, `https://api.openai.com/v1`, `https://openrouter.ai/api/v1`, `http://127.0.0.1:11434/v1` (Ollama) |
| API key  | stored encrypted; the browser only ever sees the last 4 characters                                                             |

**Test connection** lists the provider's models and checks whether they support native tool calling. Models without it still work: the agents fall back to a strict JSON protocol, with weaker results on small models.

Then map the three **tiers** to models:

| Tier     | Used for                                                     |
| -------- | ------------------------------------------------------------ |
| fast     | routing, answer evaluation, profile extraction, cheap checks |
| standard | most personas, chat, build plans                             |
| deep     | red team, investment committee, prototype specs              |

Under **Limits** you set how many agents run at once (default 5) and a daily token budget. Optional per-model prices turn token counts into a cost estimate; models without a price show tokens and "cost unknown".

**Search**: Anthropic and OpenAI models can use their built-in web search. For other providers add a Brave or Tavily key, or turn search off (findings are then estimates, not citations).

## Common setups

- **Anthropic**: protocol `anthropic`, base URL `https://api.anthropic.com`.
- **OpenAI**: protocol `openai`, base URL `https://api.openai.com/v1`.
- **OpenRouter / LiteLLM / any gateway**: protocol `openai` (or `anthropic` if the gateway speaks Messages), the gateway's base URL and key.
- **Bedrock**: through a proxy that exposes one of the two protocols (for example LiteLLM). There is no native Bedrock SDK.
- **Local models (Ollama, LM Studio, vLLM)**: protocol `openai`, base URL of the local server's `/v1`, any non-empty key if the server ignores it. Pick models with tool calling for best results.

## Environment variables (headless runs, CI, first start)

Saved settings take priority; the environment is a starting point. Detected in this order:

1. `ANTHROPIC_API_KEY` (+ optional `ANTHROPIC_BASE_URL`)
2. `OPENAI_API_KEY` (+ optional `OPENAI_BASE_URL`)
3. `MYE_LLM_BASE_URL` + `MYE_LLM_API_KEY` + `MYE_LLM_PROTOCOL` (`openai` default, or `anthropic`), with `MYE_LLM_MODEL` for every tier or `MYE_LLM_MODEL_FAST` / `_STANDARD` / `_DEEP`. `MYE_LLM_TOOL_MODE=auto|native|json` forces the tool protocol.

`MYE_FAKE_LLM=1` uses an offline fake model (no key, deterministic output) for demos and tests.

## Privacy and keys

- Keys are encrypted at rest and never appear in logs, events or test snapshots.
- A saved key is never sent to a changed base URL; re-enter it when you change the endpoint.
- The builder profile's sensitivity filter runs before any model call; personal categories are dropped and only counted.
