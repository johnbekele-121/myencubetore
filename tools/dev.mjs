#!/usr/bin/env node
// `pnpm dev`: run the whole local platform (Node :4500 + Python :4600, plus Vite once apps/web exists).
// Ctrl+C stops everything. `--no-watch` runs `start` instead of the watching `dev` script.
// Exports `startPlatform` so tools/smoke-local.mjs reuses the same logic.
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const COLORS = ["36", "35", "33", "32", "34"];
const PROVIDER_VARS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENROUTER_API_KEY", "MYE_LLM_BASE_URL", "MYE_LLM_API_KEY"];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Names only, never values. */
export function detectedProviderVars(env = process.env) {
  return PROVIDER_VARS.filter((k) => env[k]);
}

function ensureWasm() {
  if (fs.existsSync(path.join(root, "packages/engine/wasm/node"))) return;
  console.log("[dev] packages/engine/wasm/node missing, running tools/build-wasm.sh ...");
  const r = spawnSync("bash", ["tools/build-wasm.sh"], { cwd: root, stdio: "inherit" });
  if (r.status !== 0) {
    console.error("[dev] WASM build failed (see output above). Fix it, or run `pnpm build:wasm` manually, then retry.");
    process.exit(1);
  }
}

async function waitHealthy(url, label, child, timeoutMs = 30_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (child.exitCode !== null || child.signalCode) throw new Error(`${label} exited before becoming healthy`);
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(1000) });
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    await sleep(100);
  }
  throw new Error(`${label} not healthy after ${timeoutMs / 1000}s (${url})`);
}

/** Sum of RSS (KB) over a process and all its descendants. */
export function treeRssKb(pid) {
  const out = spawnSync("ps", ["-A", "-o", "pid=,ppid=,rss="], { encoding: "utf8" }).stdout ?? "";
  const rows = out.trim().split("\n").map((l) => l.trim().split(/\s+/).map(Number));
  const kids = new Map();
  for (const [p, pp, rss] of rows) kids.set(pp, [...(kids.get(pp) ?? []), [p, rss]]);
  const rssOf = new Map(rows.map(([p, , rss]) => [p, rss]));
  let total = 0;
  const stack = [pid];
  while (stack.length) {
    const p = stack.pop();
    total += rssOf.get(p) ?? 0;
    for (const [c] of kids.get(p) ?? []) stack.push(c);
  }
  return total;
}

/**
 * Start Node + Python. Returns { urls, children, startupMs, stop() }.
 * opts: { watch, ports: {node, agents}, dbPath, env, quiet, onUnexpectedExit(name, code) }
 */
export async function startPlatform(opts = {}) {
  const t0 = Date.now();
  const { watch = true, ports = {}, quiet = false } = opts;
  const nodePort = ports.node ?? 4500;
  const agentsPort = ports.agents ?? 4600;
  const nodeUrl = `http://127.0.0.1:${nodePort}`;
  const agentsUrl = `http://127.0.0.1:${agentsPort}`;
  const webUrl = `http://127.0.0.1:${ports.web ?? 5173}`;

  const localDir = path.join(root, ".mye-local");
  fs.mkdirSync(localDir, { recursive: true, mode: 0o700 });
  try {
    const st = fs.statSync(localDir);
    if (st.uid === process.getuid?.() && (st.mode & 0o077) !== 0) fs.chmodSync(localDir, 0o700);
  } catch { /* best effort */ }
  ensureWasm();

  // opts.baseEnv replaces process.env as the starting point, so callers can strip variables
  // (e.g. provider keys); opts.env can only add or override.
  // Shared secret between the two processes; returned to in-process callers (tests, perf), never printed.
  const internalToken = crypto.randomBytes(32).toString("hex");
  const env = {
    ...(opts.baseEnv ?? process.env),
    ...opts.env,
    MYE_ENV: "local",
    MYE_INTERNAL_TOKEN: internalToken,
    MYE_PORT: String(nodePort),
    MYE_AGENTS_PORT: String(agentsPort),
    MYE_AGENTS_URL: agentsUrl,
    MYE_API_URL: nodeUrl,
    ...(opts.dbPath ? { MYE_DB_PATH: opts.dbPath } : {}),
  };

  // The Vite dev server only serves the SPA: it gets a minimal env, never provider keys or the internal token.
  const webEnv = {};
  for (const k of ["PATH", "HOME", "NODE_ENV", "TMPDIR", "USER", "SHELL", "LANG", "LC_ALL", "TERM", "CI", "PNPM_HOME", "COREPACK_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "NODE_OPTIONS"]) {
    const v = (opts.baseEnv ?? process.env)[k];
    if (v !== undefined) webEnv[k] = v;
  }

  const specs = [];
  // Vite dev server only in watch mode; `start`/smoke serve the built apps/web/dist from Node.
  if (watch && fs.existsSync(path.join(root, "apps/web/package.json"))) {
    specs.push({ name: "web", cmd: "pnpm", args: ["--filter", "@mye/web", "dev"], health: webUrl, env: webEnv });
  }
  specs.push({ name: "node", cmd: "pnpm", args: ["--filter", "@mye/api", watch ? "dev" : "start"], health: `${nodeUrl}/v1/chat/health` });
  specs.push({ name: "python", cmd: "uv", args: ["run", "--package", "mye-agents", "python", "-m", "mye_agents.local"], health: `${agentsUrl}/health` });

  const children = [];
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    const live = children.filter((c) => c.proc.exitCode === null && !c.proc.signalCode);
    const signal = (sig) => live.forEach((c) => { try { process.kill(-c.proc.pid, sig); } catch { /* gone */ } });
    signal("SIGTERM");
    const t = Date.now();
    while (Date.now() - t < 5000 && live.some((c) => c.proc.exitCode === null && !c.proc.signalCode)) await sleep(50);
    signal("SIGKILL");
  };

  specs.forEach((s, i) => {
    // detached = own process group, so pnpm/uv grandchildren (tsx, python) die with the group.
    const proc = spawn(s.cmd, s.args, { cwd: root, env: s.env ?? env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    const tag = `\x1b[${COLORS[i % COLORS.length]}m[${s.name}]\x1b[0m `;
    const pipe = (st) => st.on("data", (d) => { if (!quiet) String(d).split("\n").filter(Boolean).forEach((l) => console.log(tag + l)); });
    pipe(proc.stdout);
    pipe(proc.stderr);
    proc.on("exit", (code, sig) => {
      if (stopping) return;
      if (!quiet) console.error(`${tag}exited unexpectedly (${code ?? sig})`);
      opts.onUnexpectedExit?.(s.name, code ?? 1);
      void stop();
    });
    children.push({ ...s, proc });
  });

  try {
    await Promise.all(children.filter((c) => c.health).map((c) => waitHealthy(c.health, c.name, c.proc)));
  } catch (e) {
    await stop();
    throw e;
  }
  return { nodeUrl, agentsUrl, internalToken, webUrl: children.some((c) => c.name === "web") ? webUrl : undefined, children, startupMs: Date.now() - t0, stop, isStopping: () => stopping };
}

async function main() {
  const watch = !process.argv.includes("--no-watch");
  let exitCode = 0;
  let platform;
  const shutdown = async (code) => {
    if (platform) await platform.stop();
    else await sleep(0);
    process.exit(code);
  };
  process.on("SIGINT", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));
  try {
    platform = await startPlatform({
      watch,
      onUnexpectedExit: (name, code) => {
        console.error(`[dev] ${name} exited (${code}); stopping the rest.`);
        exitCode = 1;
        setTimeout(() => process.exit(exitCode), 5500).unref();
        const wait = setInterval(() => {
          if (platform?.children.every((c) => c.proc.exitCode !== null || c.proc.signalCode)) process.exit(exitCode);
        }, 100);
        wait.unref?.();
      },
    });
  } catch (e) {
    console.error(`[dev] startup failed: ${e.message}`);
    process.exit(1);
  }
  const names = detectedProviderVars();
  if (platform.webUrl) console.log(`\nweb (vite, hot reload): ${platform.webUrl}`);
  console.log(`\nready: ${platform.nodeUrl}  (started in ${platform.startupMs} ms)  providers: ${names.length ? names.join(", ") : "none"}`);
  if (!names.length && !process.env.MYE_FAKE_LLM) console.log("hint: no LLM provider key found. Set ANTHROPIC_API_KEY (or similar), or use MYE_FAKE_LLM=1 for an offline fake.");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
