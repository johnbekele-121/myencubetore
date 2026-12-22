import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SqliteRepo } from "./repo-sqlite.js";
import { defaultEngine, type EngineClient } from "./engine.js";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

export function dbPathFromEnv(): string {
  const p = process.env.MYE_DB_PATH ?? resolve(REPO_ROOT, ".mye-local/mye.db");
  if (p !== ":memory:") mkdirSync(dirname(resolve(p)), { recursive: true });
  return p;
}

export function portFromEnv(): number {
  const p = Number(process.env.MYE_PORT ?? 4500);
  if (!Number.isInteger(p) || p < 0 || p > 65535) throw new Error("MYE_PORT must be a port number");
  return p;
}

export function agentsUrlFromEnv(): string {
  return process.env.MYE_AGENTS_URL ?? "http://127.0.0.1:4600";
}

export function webDistFromEnv(): string {
  return process.env.MYE_WEB_DIST ?? resolve(REPO_ROOT, "apps/web/dist");
}

export function engineFromEnv(): EngineClient {
  return defaultEngine();
}

export function repoFromEnv(): SqliteRepo {
  return new SqliteRepo(dbPathFromEnv());
}
