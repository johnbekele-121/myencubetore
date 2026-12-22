# @mye/contracts

JSON Schemas (`schemas/`) and the TypeScript types generated from them (`gen/ts/`).

| Schema | Top-level type | Used by |
|---|---|---|
| `report` | `Report` | api (writer), web, agents |
| `patch` | `ReportPatch` | agents and founder → api |
| `events` | `RunEvent` | agents, chat, api → web |
| `ui-action` | `UiAction` | chat (navigator, computer use) → web |
| `graph` | `BuilderGraph` | profile, engines |
| `persona` | `PersonaSpec` | agents |
| `engine` | `EngineCall` | every engine caller |

Runtime helpers: `anchor()`, `parseAnchor()`, `isAnchor()`, `isKnownEvent()`, `isEnvelope()`, `schemas`.
