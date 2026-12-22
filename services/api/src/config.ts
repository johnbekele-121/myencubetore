import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SqliteRepo } from "./repo-sqlite.js";
import { defaultEngine, type EngineClient } from "./engine.js";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

export function dbPathFromEnv(): string {
  const p = process.env.MYE_DB_PATH ?? resolve(REPO_ROOT, ".mye-local/mye.db");
  if (p !== ":memory:") {
    const dir = dirname(resolve(p));
    const created = mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (created) chmodSync(dir, 0o700); // mkdir mode is masked by umask; make sure
    hardenDbFiles(p);
  }
  return p;
}

/** The db holds the founder's ideas: owner-only, including the WAL side files. */
export function hardenDbFiles(p: string): void {
  if (p === ":memory:") return;
  for (const f of [p, `${p}-wal`, `${p}-shm`]) {
    if (existsSync(f) && (statSync(f).mode & 0o077) !== 0) chmodSync(f, 0o600);
  }
}

export function portFromEnv(): number {
  const p = Number(process.env.MYE_PORT ?? 4500);
  if (!Number.isInteger(p) || p < 0 || p > 65535) throw new Error("MYE_PORT must be a port number");
  return p;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);

/** The Python side is local-only and receives the internal token: refuse anything but http to loopback. */
export function validateAgentsUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("MYE_AGENTS_URL is not a valid URL; expected http://127.0.0.1:<port>");
  }
  if (u.protocol !== "http:" || !LOOPBACK_HOSTS.has(u.hostname) || u.username || u.password) {
    throw new Error("MYE_AGENTS_URL must be an http:// URL on a loopback host (127.0.0.1, ::1 or localhost) without credentials; refusing to start");
  }
  return raw;
}

export function agentsUrlFromEnv(): string {
  return validateAgentsUrl(process.env.MYE_AGENTS_URL ?? "http://127.0.0.1:4600");
}

export function webDistFromEnv(): string {
  return process.env.MYE_WEB_DIST ?? resolve(REPO_ROOT, "apps/web/dist");
}

export function engineFromEnv(): EngineClient {
  return defaultEngine();
}

export function repoFromEnv(): SqliteRepo {
  const path = dbPathFromEnv();
  const repo = new SqliteRepo(path);
  hardenDbFiles(path);
  return repo;
}
