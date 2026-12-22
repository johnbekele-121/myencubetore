import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { depsFromEnv } from "./config.js";

process.env.MYE_ENV ??= "local";
const port = Number(process.env.MYE_API_PORT ?? 4501);
serve({ fetch: createApp(depsFromEnv()).fetch, port }, () => console.log(`api → http://localhost:${port}/v1`));
