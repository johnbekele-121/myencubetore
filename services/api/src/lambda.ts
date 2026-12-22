import { handle } from "hono/aws-lambda";
import { createApp } from "./app.js";
import { depsFromEnv } from "./config.js";

// HTTP API (payload v2) → Hono. Deps are created once per container.
export const handler = handle(createApp(depsFromEnv()));
