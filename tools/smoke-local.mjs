#!/usr/bin/env node
// End-to-end smoke: temp DB, free ports, fake LLM, idea -> run (all personas) -> SSE until run.done -> report version > 1.
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { startPlatform, treeRssKb } from "./dev.mjs";
import { startMockLlm } from "./mock-llm.mjs";
import { completeIntake } from "./lib/intake.mjs";

const settingsMode = process.argv.includes("--settings");
const TEST_KEY = "sk-test-0000000000000000";

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once("error", reject);
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mye-smoke-"));
let platform;
let mock;
let code = 1;
const fail = (m) => { throw new Error(m); };

async function json(res, what) {
  if (!res.ok) fail(`${what}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

async function readRun(base, runId, timeoutMs) {
  const res = await fetch(`${base}/v1/runs/${runId}/events`, { headers: { accept: "text/event-stream" }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok || !res.body) fail(`events: HTTP ${res.status}`);
  const dec = new TextDecoder();
  let buf = "";
  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i).replace(/^\r?\n\r?\n/, "");
      const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
      if (!data) continue;
      const ev = JSON.parse(data);
      if (ev.type === "run.error") fail(`run.error: ${ev.code} ${ev.message}`);
      if (ev.type === "run.done") return ev;
    }
  }
  fail("event stream ended before run.done");
}

async function settingsSmoke() {
  mock = await startMockLlm({ apiKey: TEST_KEY });
  const ports = { node: await freePort(), agents: await freePort() };
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ANTHROPIC_|OPENAI_|MYE_LLM_)/.test(k) && k !== "MYE_FAKE_LLM"));
  platform = await startPlatform({
    watch: false, quiet: true, ports,
    dbPath: path.join(tmp, "mye.db"),
    baseEnv: env,
    env: { MYE_AGENTS_DB_PATH: path.join(tmp, "agents.db"), MYE_VAULT_BACKEND: "file", MYE_MASTER_KEY_PATH: path.join(tmp, "master.key"), MYE_FAKE_SEARCH: "1" }, // offline search/fetch pages for the mock model (test only)
    onUnexpectedExit: (name, c) => console.error(`smoke: ${name} exited unexpectedly (${c})`),
  });
  const base = platform.nodeUrl;
  console.log(`healthy in ${platform.startupMs} ms (node :${ports.node}, python :${ports.agents}, mock :${mock.port})`);
  const jh = { "content-type": "application/json" };
  const send = (method, p, body) => fetch(`${base}${p}`, { method, headers: jh, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const timings = {};
  const timed = async (name, fn) => { const t = Date.now(); const r = await fn(); timings[name] = Date.now() - t; return r; };

  await timed("save provider", async () => json(await send("POST", "/v1/settings/providers", {
    id: "mock", name: "Mock", protocol: "openai", baseUrl: `${mock.url}/v1`, apiKey: TEST_KEY,
  }), "save provider"));

  const rawSettings = await (await fetch(`${base}/v1/settings`)).text();
  if (rawSettings.includes("apiKey") || rawSettings.includes("sk-test")) fail("GET /v1/settings leaked the key");
  const settings = JSON.parse(rawSettings);
  const prov = (settings.providers ?? []).find((p) => p.id === "mock") ?? fail("provider mock missing from settings");
  if (prov.hasKey !== true) fail(`expected hasKey true, got ${prov.hasKey}`);

  const test = await timed("test connection", async () => json(await send("POST", "/v1/settings/providers/mock/test"), "test connection"));
  if (!test.ok) fail(`connection test failed: ${JSON.stringify(test.error ?? test).slice(0, 300)}`);
  const ids = (test.models ?? []).map((m) => m.id);
  if (!ids.includes("mock-small") || !ids.includes("mock-large")) fail(`models not listed: ${ids.join(",")}`);

  const route = { providerId: "mock", model: "mock-small", fallbacks: [] };
  await json(await send("PUT", "/v1/settings/tiers", { fast: route, standard: route, deep: route }), "set tiers");
  await json(await send("PUT", "/v1/settings/search", { backend: "off" }), "set search");

  const ideaId = `smoke-${Date.now().toString(36)}`;
  const raw = "Surplus restaurant meals delivered to night-shift workers";
  await json(await send("POST", "/v1/ideas", { id: ideaId, raw }), "create idea");
  await completeIntake(base, ideaId);
  const t0 = Date.now();
  const started = await json(await send("POST", "/v1/runs", { ideaId, personas: ["intake", "market"] }), "start run");
  const runId = started.runId ?? fail("no runId in start response");
  const done = await readRun(base, runId, 120_000);
  timings.run = Date.now() - t0;
  if (done.failed?.length) fail(`run.done lists failed personas: ${done.failed.join(", ")}`);
  const latest = await json(await fetch(`${base}/v1/reports/${ideaId}/versions/latest`), "latest report");
  const version = latest.version ?? latest.report?.version;
  if (!(version > 1)) fail(`expected report version > 1, got ${version}`);

  const s = mock.stats;
  if (s.chatCalls === 0) fail("mock saw no chat calls");
  if (s.chatCallsWithBearer !== s.chatCalls) fail(`${s.chatCalls - s.chatCallsWithBearer} of ${s.chatCalls} chat calls lacked the bearer`);
  const run = await json(await fetch(`${base}/v1/runs/${runId}`), "get run");
  const st = run.status ?? run;
  const usageIn = st.tokensIn;
  const usageOut = st.tokensOut;
  if (!(usageIn > 0) || !(usageOut > 0)) fail(`run shows no usage: in=${usageIn} out=${usageOut}`);

  console.log(`timings (ms): ${Object.entries(timings).map(([k, v]) => `${k}=${v}`).join(" ")}`);
  console.log(`run ${runId} done; report version ${version}; failed personas: none; usage in=${usageIn} out=${usageOut}`);
  console.log(`mock saw: ${JSON.stringify(s.requests)}; auth header names: ${s.authHeaderNames.join(",")}; chat calls ${s.chatCalls} (all with bearer)`);
  console.log("smoke --settings: OK");
}

try {
  if (settingsMode) {
    await settingsSmoke();
    code = 0;
  } else {
    const ports = { node: await freePort(), agents: await freePort() };
    platform = await startPlatform({
      watch: false, quiet: true, ports,
      dbPath: path.join(tmp, "mye.db"),
      env: { MYE_FAKE_LLM: "1" },
      onUnexpectedExit: (name, c) => console.error(`smoke: ${name} exited unexpectedly (${c})`),
    });
    const base = platform.nodeUrl;
    console.log(`healthy in ${platform.startupMs} ms (node :${ports.node}, python :${ports.agents})`);

    const ideaId = `smoke-${Date.now().toString(36)}`;
    const raw = "Surplus restaurant meals delivered to night-shift workers";
    const jh = { "content-type": "application/json" };
    await json(await fetch(`${base}/v1/ideas`, { method: "POST", headers: jh, body: JSON.stringify({ id: ideaId, raw }) }), "create idea");
    await completeIntake(base, ideaId);

    const t0 = Date.now();
    const started = await json(await fetch(`${base}/v1/runs`, {
      method: "POST", headers: jh,
      body: JSON.stringify({ ideaId }),
    }), "start run");
    const runId = started.runId ?? fail("no runId in start response");
    const done = await readRun(base, runId, 120_000);
    const runMs = Date.now() - t0;

    if (done.failed?.length) fail(`run.done lists failed personas: ${done.failed.join(", ")}`);
    const latest = await json(await fetch(`${base}/v1/reports/${ideaId}/versions/latest`), "latest report");
    const version = latest.version ?? latest.report?.version;
    if (!(version > 1)) fail(`expected report version > 1, got ${version}`);

    const rss = Object.fromEntries(platform.children.map((c) => [c.name, (treeRssKb(c.proc.pid) / 1024).toFixed(0)]));
    console.log(`run ${runId} done in ${runMs} ms; report version ${version}; failed personas: none`);
    console.log(`RSS (process tree, MB): ${Object.entries(rss).map(([k, v]) => `${k}=${v}`).join(" ")}`);
    console.log("smoke: OK");
    code = 0;
  }
} catch (e) {
  console.error(`smoke: FAILED: ${e.message}`);
} finally {
  if (platform) await platform.stop();
  if (mock) await mock.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
process.exit(code);
