#!/usr/bin/env node
// Dependency-free OpenAI-compatible mock model server for `smoke-local.mjs --settings`.
// Deterministic: intake and market get one valid propose_patch each (same shapes as the offline fake), every
// other persona gets a short text. Requires `Authorization: Bearer <apiKey>`. Records auth header NAMES only.
import http from "node:http";
import { fileURLToPath } from "node:url";

const MODELS = ["mock-small", "mock-large"];

const PATCHES = {
  intake: {
    reason: "mock intake",
    ops: [
      { op: "setThesis", thesis: "A synthetic mock thesis for a generic example idea." },
      { op: "setAssumption", assumptionId: "A1", status: "open", text: "Synthetic mock assumption 1." },
      { op: "setAssumption", assumptionId: "A2", status: "open", text: "Synthetic mock assumption 2." },
    ],
  },
  market: {
    reason: "mock market",
    ops: [{
      op: "addFinding",
      finding: {
        id: "f-market-market", persona: "market", dimension: "market",
        text: "Synthetic mock finding from the market analyst.",
        grounding: { kind: "estimate", method: "mock model" },
      },
    }],
  },
};

const textOf = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p?.text ?? "").join("") : "");

function personaOf(body) {
  const sys = (body.messages ?? []).filter((m) => m.role === "system").map((m) => textOf(m.content)).join("\n");
  const head = sys.slice(0, 400);
  if (/Intake Strategist/i.test(head)) return "intake";
  if (/Market Analyst/i.test(head)) return "market";
  return undefined;
}

/** Decide the reply: { text } or { call: {name, args} }. */
function decide(body) {
  const tools = (body.tools ?? []).map((t) => t.function?.name);
  const msgs = body.messages ?? [];
  const persona = personaOf(body);
  const patched = msgs.some((m) => m.role === "assistant" && (m.tool_calls ?? []).some((c) => c.function?.name === "propose_patch"));
  if (persona && PATCHES[persona] && tools.includes("propose_patch") && !patched) {
    return { call: { name: "propose_patch", args: PATCHES[persona] } };
  }
  if (persona) return { text: `${persona} summary: mock run complete.` };
  if (tools.includes("ping") && !msgs.some((m) => m.role === "tool")) return { call: { name: "ping", args: {} } };
  return { text: "ok" };
}

const sse = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

export async function startMockLlm({ apiKey = "sk-test-0000000000000000" } = {}) {
  const stats = {
    requests: {}, // "METHOD /path" -> count
    authHeaderNames: [], // names only, never values
    chatCalls: 0,
    chatCallsWithBearer: 0,
    unauthorized: 0,
    chatStreams: 0,
    toolCalls: 0,
  };
  const seenNames = new Set();
  const server = http.createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0];
    const k = `${req.method} ${path}`;
    stats.requests[k] = (stats.requests[k] ?? 0) + 1;
    for (const n of Object.keys(req.headers)) {
      if (/auth|key|token/i.test(n) && !seenNames.has(n)) { seenNames.add(n); stats.authHeaderNames.push(n); }
    }
    const chat = req.method === "POST" && path === "/v1/chat/completions";
    if (chat) stats.chatCalls++;
    const ok = req.headers.authorization === `Bearer ${apiKey}`;
    if (!ok) {
      stats.unauthorized++;
      req.resume();
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "invalid api key", type: "invalid_request_error", code: "invalid_api_key" } }));
      return;
    }
    if (chat) stats.chatCallsWithBearer++;
    if (req.method === "GET" && path === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: MODELS.map((id) => ({ id, object: "model", owned_by: "mock" })) }));
      return;
    }
    if (!chat) {
      req.resume();
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "not found", type: "invalid_request_error" } }));
      return;
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "bad json" } }));
        return;
      }
      const d = decide(body);
      if (d.call) stats.toolCalls++;
      const model = body.model ?? MODELS[0];
      const inTok = Math.max(1, Math.ceil(JSON.stringify(body.messages ?? []).length / 4));
      const outTok = d.call ? 20 : 8;
      const usage = { prompt_tokens: inTok, completion_tokens: outTok, total_tokens: inTok + outTok };
      const base = { id: "chatcmpl-mock", object: "chat.completion.chunk", created: 0, model };
      const finish = d.call ? "tool_calls" : "stop";
      if (body.stream) {
        stats.chatStreams++;
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        if (d.call) {
          sse(res, { ...base, choices: [{ index: 0, delta: { role: "assistant", content: null, tool_calls: [{ index: 0, id: `call_${stats.toolCalls}`, type: "function", function: { name: d.call.name, arguments: "" } }] }, finish_reason: null }] });
          const args = JSON.stringify(d.call.args);
          const mid = Math.floor(args.length / 2);
          for (const part of [args.slice(0, mid), args.slice(mid)]) {
            sse(res, { ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: part } }] }, finish_reason: null }] });
          }
        } else {
          sse(res, { ...base, choices: [{ index: 0, delta: { role: "assistant", content: d.text }, finish_reason: null }] });
        }
        sse(res, { ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }] });
        if (body.stream_options?.include_usage) sse(res, { ...base, choices: [], usage });
        res.end("data: [DONE]\n\n");
        return;
      }
      const message = d.call
        ? { role: "assistant", content: null, tool_calls: [{ id: `call_${stats.toolCalls}`, type: "function", function: { name: d.call.name, arguments: JSON.stringify(d.call.args) } }] }
        : { role: "assistant", content: d.text };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "chatcmpl-mock", object: "chat.completion", created: 0, model, choices: [{ index: 0, message, finish_reason: finish }], usage }));
    });
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    stats,
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); }),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const m = await startMockLlm();
  console.log(`mock-llm listening on ${m.url} (expects Bearer sk-test-0000000000000000)`);
}
