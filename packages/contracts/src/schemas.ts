// Raw JSON Schemas, for runtime validation (e.g. Ajv in services) and for docs.
import report from "../schemas/report.schema.json" with { type: "json" };
import patch from "../schemas/patch.schema.json" with { type: "json" };
import events from "../schemas/events.schema.json" with { type: "json" };
import uiAction from "../schemas/ui-action.schema.json" with { type: "json" };
import graph from "../schemas/graph.schema.json" with { type: "json" };
import persona from "../schemas/persona.schema.json" with { type: "json" };
import engine from "../schemas/engine.schema.json" with { type: "json" };
import settings from "../schemas/settings.schema.json" with { type: "json" };
import runs from "../schemas/runs.schema.json" with { type: "json" };

export const schemas = { runs, settings, report, patch, events, uiAction, graph, persona, engine } as const;
