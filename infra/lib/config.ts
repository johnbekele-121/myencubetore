import { fileURLToPath } from "node:url";
import * as path from "node:path";

/** Repo root, resolved from this file so synth works from any cwd. */
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const repoPath = (...p: string[]) => path.join(ROOT, ...p);

export type EnvName = "dev" | "prod";

export interface MyeConfig {
  envName: EnvName;
  isProd: boolean;
  region: string;
  account: string | undefined;
  budgetEmail: string;
  /** Daily token budget across all users before the alarm fires. */
  dailyTokenAlarm: number;
}

/**
 * Lambda build outputs. Keep in sync with tools/build-lambdas.sh and each service's CLAUDE.md.
 * Python services are built into `.build/` (site-packages + source) for arm64.
 */
export const ASSETS = {
  engine: { dir: repoPath("target/lambda/engine-lambda") },
  api: { dir: repoPath("services/api/dist"), handler: "index.handler" },
  chat: { dir: repoPath("services/chat/dist"), handler: "index.handler" },
  profile: { dir: repoPath("services/profile/.build"), handler: "mye_profile.lambda_handler.handler" },
  persona: { dir: repoPath("services/agents/.build"), handler: "mye_agents.lambda_handler.persona_handler" },
  pipelineAsl: repoPath("services/agents/pipeline_asl.json"),
} as const;

export const APP_PREFIX = "mye";
