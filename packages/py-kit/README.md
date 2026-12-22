# mye-kit

Shared Python for `services/agents` and `services/profile`.

| Module | What it does |
|---|---|
| `contracts` | Pydantic models mirroring `packages/contracts/schemas`. `model.dump()` gives schema-shaped camelCase JSON. |
| `schemas` | Loads the JSON Schemas (`$MYE_SCHEMAS_DIR` or repo lookup) and validates payloads with cross-file `$ref`s. |
| `events` | `LocalBus` (in-memory + `.mye-local/events/*.jsonl`) and `NodeEventPublisher` (batched async POST to the local Node `/internal/events`). Monotonic `seq`, secret redaction. |
| `redact` | Masks `sk-…`, `AKIA…`, bearer tokens, `api_key=…`. `RedactingFilter` for any logger. |
| `engine` | `EngineClient`; default `InProcessTransport` calls the Rust engines via the `mye_engine` PyO3 module (`default_engine()`). `HttpTransport` and `LocalTransport` for tests. |

```bash
pytest packages/py-kit -q
```
