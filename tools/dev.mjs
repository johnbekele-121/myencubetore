#!/usr/bin/env node
// `pnpm dev`: run the whole platform locally. Ctrl+C stops everything.
// Services that aren't scaffolded yet are skipped with a note, so this works while the repo grows.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const has = (p) => fs.existsSync(path.join(root, p));
const which = (cmd) => spawnSync(process.platform === "win32" ? "where" : "which", [cmd]).status === 0;
const env = { ...process.env, MYE_ENV: "local", MYE_EVENT_BUS: "local", MYE_BUS_URL: "http://localhost:4510", DYNAMODB_ENDPOINT: "http://localhost:8000" };

const procs = [];
const colors = ["36", "35", "33", "32", "34", "31", "90"];
function run(name, cmd, args, opts = {}) {
  const c = colors[procs.length % colors.length];
  const p = spawn(cmd, args, { cwd: root, env, stdio: ["ignore", "pipe", "pipe"], ...opts });
  const tag = `\x1b[${c}m[${name}]\x1b[0m `;
  const pipe = (s) => s.on("data", (d) => String(d).split("\n").filter(Boolean).forEach((l) => console.log(tag + l)));
  pipe(p.stdout); pipe(p.stderr);
  p.on("exit", (code) => console.log(`${tag}exited (${code})`));
  procs.push(p);
}
const skip = (name, why) => console.log(`\x1b[90m[${name}] skipped: ${why}\x1b[0m`);

run("bus", "node", ["tools/local-bus.mjs"]);

if (which("docker")) {
  spawnSync("docker", ["rm", "-f", "mye-dynamodb"], { stdio: "ignore" });
  run("dynamodb", "docker", ["run", "--rm", "--name", "mye-dynamodb", "-p", "8000:8000", "amazon/dynamodb-local", "-jar", "DynamoDBLocal.jar", "-inMemory", "-sharedDb"]);
} else skip("dynamodb", "docker not found");

if (has("apps/web/package.json")) run("web", "pnpm", ["--filter", "@mye/web", "dev"]); else skip("web", "apps/web not scaffolded");
if (has("services/api/package.json")) run("api", "pnpm", ["--filter", "@mye/api", "dev"]); else skip("api", "services/api not scaffolded");
if (has("services/chat/package.json")) run("chat", "pnpm", ["--filter", "@mye/chat", "dev"]); else skip("chat", "services/chat not scaffolded");

const uv = which("uv");
if (has("services/profile/pyproject.toml") && uv) run("profile", "uv", ["run", "--package", "mye-profile", "python", "-m", "mye_profile.local"]);
else skip("profile", uv ? "services/profile not scaffolded" : "uv not installed (https://docs.astral.sh/uv/)");
if (has("services/agents/pyproject.toml") && uv) run("agents", "uv", ["run", "--package", "mye-agents", "python", "-m", "mye_agents.local"]);
else skip("agents", uv ? "services/agents not scaffolded" : "uv not installed");

const stop = () => { procs.forEach((p) => p.kill("SIGTERM")); if (which("docker")) spawnSync("docker", ["rm", "-f", "mye-dynamodb"], { stdio: "ignore" }); process.exit(0); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
