#!/usr/bin/env node
// End-to-end smoke: temp DB, free ports, fake LLM, idea -> run (all personas) -> SSE until run.done -> report version > 1.
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { startPlatform, treeRssKb } from "./dev.mjs";

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once("error", reject);
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mye-smoke-"));
let platform;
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

try {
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

  const t0 = Date.now();
  const started = await json(await fetch(`${base}/v1/runs`, {
    method: "POST", headers: jh,
    body: JSON.stringify({ ideaId, raw, scenario: { market: "US", funding: "bootstrapped" } }),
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
} catch (e) {
  console.error(`smoke: FAILED: ${e.message}`);
} finally {
  if (platform) await platform.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
}
process.exit(code);
