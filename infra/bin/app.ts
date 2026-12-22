import { App, Tags } from "aws-cdk-lib";
import type { EnvName, MyeConfig } from "../lib/config.js";
import { CoreStack } from "../lib/core-stack.js";
import { EngineStack } from "../lib/engine-stack.js";
import { ApiStack } from "../lib/api-stack.js";
import { AgentsStack } from "../lib/agents-stack.js";
import { ChatStack } from "../lib/chat-stack.js";
import { EdgeStack } from "../lib/edge-stack.js";
import { ObservabilityStack } from "../lib/observability-stack.js";

export function buildApp(app: App): void {
  const envName = (app.node.tryGetContext("env") ?? "dev") as EnvName;
  if (envName !== "dev" && envName !== "prod") throw new Error(`Unknown env "${envName}" (use -c env=dev|prod)`);
  const envs = (app.node.tryGetContext("environments") ?? {}) as Record<string, { account?: string }>;
  const region = (app.node.tryGetContext("region") as string | undefined) ?? "eu-central-1";
  const account = envs[envName]?.account || process.env.CDK_DEFAULT_ACCOUNT || undefined;

  const cfg: MyeConfig = {
    envName,
    isProd: envName === "prod",
    region,
    account,
    budgetEmail: (app.node.tryGetContext("budgetEmail") as string | undefined) ?? "alerts@example.com",
    dailyTokenAlarm: Number(app.node.tryGetContext("dailyTokenAlarm") ?? 5_000_000),
  };
  const env = { account, region };
  const name = (s: string) => `Mye-${envName}-${s}`;

  const core = new CoreStack(app, name("Core"), { env, cfg });
  const engine = new EngineStack(app, name("Engine"), { env, core: core.refs });
  const refs = { ...core.refs, engineFn: engine.engineFn };
  const api = new ApiStack(app, name("Api"), { env, refs });
  const agents = new AgentsStack(app, name("Agents"), { env, refs, applyPatchFn: api.apiFn });
  const chat = new ChatStack(app, name("Chat"), { env, refs, pipeline: agents.pipeline, personaFn: agents.personaFn });
  new EdgeStack(app, name("Edge"), { env, cfg, httpApi: api.httpApi, chatUrl: chat.chatUrl });
  new ObservabilityStack(app, name("Observability"), {
    env,
    cfg,
    functions: [engine.engineFn, api.apiFn, api.profileFn, agents.personaFn, chat.chatFn],
  });

  Tags.of(app).add("app", "myencubetore");
  Tags.of(app).add("env", envName);
}

if (process.env.MYE_CDK_NO_MAIN !== "1") {
  const app = new App();
  buildApp(app);
  app.synth();
}
