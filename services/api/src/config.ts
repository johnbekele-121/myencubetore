import { localPublisher, appSyncPublisher, type Publisher } from "@mye/events";
import { DynamoRepo } from "./repo-dynamo.js";
import { InMemoryRepo, type Repo } from "./repo.js";
import { HttpEngineClient, LambdaEngineClient, type EngineClient } from "./engine.js";

const req = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`missing env ${k}`);
  return v;
};

export function depsFromEnv(): { repo: Repo; engine: EngineClient; events: Publisher } {
  const local = process.env.MYE_ENV === "local";
  return {
    repo: process.env.MYE_APP_TABLE ? new DynamoRepo(process.env.MYE_APP_TABLE) : local ? new InMemoryRepo() : new DynamoRepo(req("MYE_APP_TABLE")),
    engine: process.env.MYE_ENGINE_URL ? new HttpEngineClient(process.env.MYE_ENGINE_URL) : new LambdaEngineClient(req("MYE_ENGINE_FN")),
    events:
      process.env.MYE_EVENT_BUS === "appsync"
        ? appSyncPublisher(req("MYE_EVENTS_HTTP_DOMAIN"), () => ({ "x-api-key": req("MYE_EVENTS_API_KEY") }))
        : localPublisher(),
  };
}
