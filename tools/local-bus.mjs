#!/usr/bin/env node
// Local stand-in for AppSync Events. Node built-ins only (no `ws` dependency).
//   Publish:   POST http://localhost:4510/event  {"channel":"runs/<runId>","events":["<json string>", ...]}
//   Subscribe: ws://localhost:4510/runs/<runId>  (path = channel; "/runs/*" receives every run)
// Text frames only, no compression, no auth: local dev only.
import http from "node:http";
import crypto from "node:crypto";

const PORT = Number(process.env.MYE_BUS_PORT ?? 4510);
const subs = new Map(); // channel -> Set<socket>

function frame(text) {
  const payload = Buffer.from(text);
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0x81, len]) : len < 65536 ? Buffer.from([0x81, 126, len >> 8, len & 255]) : (() => {
    const b = Buffer.alloc(10); b[0] = 0x81; b[1] = 127; b.writeBigUInt64BE(BigInt(len), 2); return b;
  })();
  return Buffer.concat([head, payload]);
}

function deliver(channel, data) {
  const targets = [...(subs.get(channel) ?? []), ...(channel.startsWith("runs/") ? (subs.get("runs/*") ?? []) : [])];
  for (const s of targets) if (!s.destroyed) s.write(frame(JSON.stringify({ type: "data", channel, event: data })));
  return targets.length;
}

const server = http.createServer((req, res) => {
  if (req.method === "POST" && req.url === "/event") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      try {
        const { channel, events } = JSON.parse(body);
        if (typeof channel !== "string" || !Array.isArray(events)) throw new Error("need {channel, events[]}");
        let n = 0;
        for (const e of events) n = deliver(channel, e);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ successful: events.length, subscribers: n }));
      } catch (err) {
        res.writeHead(400).end(String(err));
      }
    });
    return;
  }
  if (req.url === "/health") return void res.writeHead(200).end("ok");
  res.writeHead(404).end();
});

server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  if (!key) return socket.destroy();
  const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const channel = decodeURIComponent((req.url ?? "/").slice(1)) || "runs/*";
  if (!subs.has(channel)) subs.set(channel, new Set());
  subs.get(channel).add(socket);
  socket.write(frame(JSON.stringify({ type: "subscribe_success", channel })));
  socket.on("data", (buf) => {
    const op = buf[0] & 0x0f;
    if (op === 0x8) socket.end(); // close
    if (op === 0x9) socket.write(Buffer.from([0x8a, 0])); // ping → pong
  });
  const drop = () => subs.get(channel)?.delete(socket);
  socket.on("close", drop);
  socket.on("error", drop);
});

server.listen(PORT, () => console.log(`[bus] local event bus on ws://localhost:${PORT} (POST /event to publish)`));
