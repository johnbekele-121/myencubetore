#!/usr/bin/env node
// `pnpm perf`: local performance check against the phase-5 targets. Non-watch platform, temp DBs, fake LLM.
// Measures cold start, idle RSS (actual server pids, not pnpm/uv wrappers), fake full run, SSE latency.
// Writes .mye-local/perf.json. Exits 1 when a target is missed unless --no-fail.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { root, startPlatform } from "./dev.mjs";
import { completeIntake } from "./lib/intake.mjs";

const noFail = process.argv.includes("--no-fail");
const TARGETS = { coldStartMs: 5000, rssNodeMb: 150, rssPythonMb: 200, fullRunMs: 10_000, sseP95Ms: 200 };
const STARTS = 3;
const RUNS = 3;
const PROBE_EVENTS = 200;
const IDLE_MS = 5000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (a) => [...a].sort((x, y) => x - y)[Math.floor((a.length - 1) / 2)];
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]; };
const round = (n, d = 1) => Math.round(n * 10 ** d) / 10 ** d;
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once("error", reject);
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
});

const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ANTHROPIC_|OPENAI_|GEMINI_|GOOGLE_API_|OPENROUTER_|MYE_LLM_)/.test(k)));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mye-perf-"));
let platform;

async function boot(tag) {
  const ports = { node: await freePort(), agents: await freePort() };
  const p = await startPlatform({
    watch: false, quiet: true, ports, baseEnv,
    dbPath: path.join(tmp, `${tag}.db`),
    env: { MYE_FAKE_LLM: "1", MYE_AGENTS_DB_PATH: path.join(tmp, `${tag}-agents.db`) },
    onUnexpectedExit: (name, c) => console.error(`perf: ${name} exited unexpectedly (${c})`),
  });
  return { p, ports };
}

/** RSS (MB) of the process listening on a port (the real server, not the pnpm/uv wrapper). */
function listenerRssMb(port) {
  const pids = (spawnSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" }).stdout ?? "").split("\n").filter(Boolean);
  if (!pids.length) throw new Error(`no listener on :${port}`);
  const kb = pids.map((pid) => Number((spawnSync("ps", ["-o", "rss=", "-p", pid], { encoding: "utf8" }).stdout ?? "0").trim() || 0));
  return Math.max(...kb) / 1024;
}

async function* sse(url, signal) {
  const res = await fetch(url, { headers: { accept: "text/event-stream" }, signal });
  if (!res.ok || !res.body) throw new Error(`events: HTTP ${res.status}`);
  const dec = new TextDecoder();
  let buf = "";
  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i).replace(/^\r?\n\r?\n/, "");
      const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
      if (data) yield { ev: JSON.parse(data), at: Date.now() };
    }
  }
}

const jh = { "content-type": "application/json" };
async function post(base, p, body, headers = jh) {
  const r = await fetch(`${base}${p}`, { method: "POST", headers, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${p}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

async function fakeRun(base, n) {
  const ideaId = `perf-${Date.now().toString(36)}-${n}`;
  const raw = "Surplus restaurant meals delivered to night-shift workers";
  await post(base, "/v1/ideas", { id: ideaId, raw });
  await completeIntake(base, ideaId);
  const t0 = Date.now();
  const { runId } = await post(base, "/v1/runs", { ideaId });
  const lat = [];
  const agents = new Set();
  const connected = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 120_000);
  try {
    for await (const { ev, at } of sse(`${base}/v1/runs/${runId}/events`, ac.signal)) {
      if (ev.type === "run.error") throw new Error(`run.error: ${ev.code} ${ev.message}`);
      if (ev.type === "agent.done") agents.add(ev.agentId);
      const ts = Date.parse(ev.ts);
      if (ts >= connected) lat.push(at - ts); // live events only; replayed history would measure the wrong thing
      if (ev.type === "run.done") {
        if (agents.size !== 11) throw new Error(`fake run covered ${agents.size} personas, expected 11`);
        return { ms: Date.now() - t0, lat };
      }
    }
  } finally { clearTimeout(timer); ac.abort(); }
  throw new Error("stream ended before run.done");
}

/** Synthetic events through /internal/events, timed until they show up on the SSE stream. */
async function probe(base, token) {
  const runId = `perf-probe-${Date.now().toString(36)}`;
  const auth = { ...jh, authorization: `Bearer ${token}` };
  const mk = (seq, text) => ({ runId, seq, ts: new Date().toISOString(), type: "text.delta", agentId: "probe", text });
  await post(base, "/internal/events", { events: [mk(0, "0")] }, auth);
  const sent = new Map();
  const lat = [];
  const ac = new AbortController();
  const reader = (async () => {
    try {
      for await (const { ev, at } of sse(`${base}/v1/runs/${runId}/events`, ac.signal)) {
        const t = sent.get(ev.seq);
        if (t !== undefined) { lat.push(at - t); if (lat.length >= PROBE_EVENTS) return; }
      }
    } catch (e) { if (e.name !== "AbortError") throw e; }
  })();
  await sleep(200); // let the subscription attach
  for (let i = 1; i <= PROBE_EVENTS; i++) {
    sent.set(i, Date.now());
    await post(base, "/internal/events", { events: [mk(i, String(i))] }, auth);
    await sleep(10);
  }
  await Promise.race([reader, sleep(5000)]);
  ac.abort();
  return lat;
}

const stats = (a) => ({ n: a.length, p50: round(pct(a, 0.5)), p95: round(pct(a, 0.95)), max: round(Math.max(...a)) });
const result = { at: new Date().toISOString(), node: process.version, platform: `${process.platform}-${process.arch}`, targets: TARGETS };
let code = 1;
try {
  // cold start
  const starts = [];
  for (let i = 0; i < STARTS; i++) {
    const { p } = await boot(`cold${i}`);
    starts.push(p.startupMs);
    await p.stop();
  }
  result.coldStartMs = { runs: starts, median: median(starts) };

  // idle RSS, fake runs, SSE latency on one long-lived platform
  const { p, ports } = await boot("main");
  platform = p;
  await sleep(IDLE_MS);
  result.rssMb = { node: round(listenerRssMb(ports.node)), python: round(listenerRssMb(ports.agents)) };

  const runs = [];
  const runLat = [];
  for (let i = 0; i < RUNS; i++) { const r = await fakeRun(p.nodeUrl, i); runs.push(r.ms); runLat.push(...r.lat); }
  result.fullRunMs = { runs, median: median(runs) };
  result.rssAfterRunsMb = { node: round(listenerRssMb(ports.node)), python: round(listenerRssMb(ports.agents)) };
  result.sseRunEventsMs = runLat.length ? stats(runLat) : null;

  result.sseProbeMs = stats(await probe(p.nodeUrl, p.internalToken));

  const rows = [
    ["cold start (median of 3)", `${result.coldStartMs.median} ms`, `< ${TARGETS.coldStartMs} ms`, result.coldStartMs.median < TARGETS.coldStartMs],
    ["idle RSS node", `${result.rssMb.node} MB`, `< ${TARGETS.rssNodeMb} MB`, result.rssMb.node < TARGETS.rssNodeMb],
    ["idle RSS python", `${result.rssMb.python} MB`, `< ${TARGETS.rssPythonMb} MB`, result.rssMb.python < TARGETS.rssPythonMb],
    ["fake full run (median of 3)", `${result.fullRunMs.median} ms`, `< ${TARGETS.fullRunMs} ms`, result.fullRunMs.median < TARGETS.fullRunMs],
    ["SSE latency p95 (probe)", result.sseProbeMs ? `${result.sseProbeMs.p95} ms (p50 ${result.sseProbeMs.p50}, max ${result.sseProbeMs.max}, n ${result.sseProbeMs.n})` : "n/a", `< ${TARGETS.sseP95Ms} ms`, !!result.sseProbeMs && result.sseProbeMs.p95 < TARGETS.sseP95Ms && result.sseProbeMs.n >= PROBE_EVENTS],
  ];
  if (result.sseRunEventsMs) rows.push(["SSE latency p95 (run events)", `${result.sseRunEventsMs.p95} ms (p50 ${result.sseRunEventsMs.p50}, max ${result.sseRunEventsMs.max}, n ${result.sseRunEventsMs.n})`, `< ${TARGETS.sseP95Ms} ms`, result.sseRunEventsMs.p95 < TARGETS.sseP95Ms]);
  result.pass = rows.every((r) => r[3]);
  const w = rows.map((_, c) => Math.max(...rows.map((r) => String(r[c]).length)));
  for (const r of rows) console.log(`${r[3] ? "ok  " : "MISS"} ${String(r[0]).padEnd(w[0])}  ${String(r[1]).padEnd(w[1])}  target ${r[2]}`);
  console.log(`runs: ${runs.join(", ")} ms; cold starts: ${starts.join(", ")} ms; RSS after runs: node ${result.rssAfterRunsMb.node} MB, python ${result.rssAfterRunsMb.python} MB`);
  fs.mkdirSync(path.join(root, ".mye-local"), { recursive: true });
  fs.writeFileSync(path.join(root, ".mye-local/perf.json"), `${JSON.stringify(result, null, 2)}\n`);
  code = result.pass || noFail ? 0 : 1;
} catch (e) {
  console.error(`perf: FAILED: ${e.stack ?? e.message}`);
  code = 1;
} finally {
  if (platform) await platform.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
}
process.exit(code);
