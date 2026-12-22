import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { localPublisher, appSyncPublisher, type Publisher } from "@mye/events";
import { SqliteRepo } from "./repo-sqlite.js";
import type { Repo } from "./repo.js";
import { HttpEngineClient, LambdaEngineClient, type EngineClient } from "./engine.js";

const req = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`missing env ${k}`);
  return v;
};

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

export function dbPathFromEnv(): string {
  const p = process.env.MYE_DB_PATH ?? resolve(REPO_ROOT, ".mye-local/mye.db");
  if (p !== ":memory:") mkdirSync(dirname(resolve(p)), { recursive: true });
  return p;
}

export function depsFromEnv(): { repo: Repo; engine: EngineClient; events: Publisher } {
  return {
    repo: new SqliteRepo(dbPathFromEnv()),
    engine: process.env.MYE_ENGINE_URL ? new HttpEngineClient(process.env.MYE_ENGINE_URL) : new LambdaEngineClient(req("MYE_ENGINE_FN")),
    events:
      process.env.MYE_EVENT_BUS === "appsync"
        ? appSyncPublisher(req("MYE_EVENTS_HTTP_DOMAIN"), () => ({ "x-api-key": req("MYE_EVENTS_API_KEY") }))
        : localPublisher(),
  };
}
