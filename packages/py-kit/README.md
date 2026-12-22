# mye-kit

Shared Python for `services/agents` and `services/profile`.

| Module | What it does |
|---|---|
| `contracts` | Pydantic models mirroring `packages/contracts/schemas`. `model.dump()` gives schema-shaped camelCase JSON. |
| `schemas` | Loads the JSON Schemas (`$MYE_SCHEMAS_DIR` or repo lookup) and validates payloads with cross-file `$ref`s. |
| `events` | `LocalBus` (in-memory + `.mye-local/events/*.jsonl`) and `AppSyncPublisher` (SigV4 HTTP publish). Monotonic `seq`, secret redaction. |
| `redact` | Masks `sk-…`, `AKIA…`, bearer tokens, `api_key=…`. `RedactingFilter` for any logger. |
| `engine` | `EngineClient` for the Rust engines over Lambda, local HTTP, or an in-process callable. |

```bash
pytest packages/py-kit -q
```
