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
import qa from "../schemas/qa.schema.json" with { type: "json" };
import chat from "../schemas/chat.schema.json" with { type: "json" };
import profile from "../schemas/profile.schema.json" with { type: "json" };
import stages from "../schemas/stages.schema.json" with { type: "json" };
import ideas from "../schemas/ideas.schema.json" with { type: "json" };
import rubric from "../schemas/rubric.schema.json" with { type: "json" };

export const schemas = { qa, chat, profile, stages, ideas, runs, settings, report, patch, events, uiAction, graph, persona, engine, rubric } as const;
