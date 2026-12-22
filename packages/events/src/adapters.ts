import { isEnvelope } from "@mye/contracts";

/** Raw transport: delivers parsed objects for one channel. Envelope checks and ordering happen above it. */
export interface BusAdapter {
  subscribe(channel: string, onMessage: (msg: unknown) => void): () => void;
}

export type HeaderProvider = () => Promise<Record<string, string>> | Record<string, string>;

export const runChannel = (runId: string) => `runs/${runId}`;

/* ---------- local dev bus (tools/dev) ---------- */
// Protocol: see README. Client → {"op":"sub","channel"} · Server → {"op":"event","channel","event"}.
export function localAdapter(url = "ws://localhost:4510"): BusAdapter {
  return {
    subscribe(channel, onMessage) {
      const ws = new WebSocket(url);
      ws.onopen = () => ws.send(JSON.stringify({ op: "sub", channel }));
      ws.onmessage = (m) => {
        const msg = safeParse(String(m.data)) as { op?: string; channel?: string; event?: unknown } | null;
        if (msg?.op === "event" && msg.channel === channel) onMessage(msg.event);
      };
      return () => ws.close();
    },
  };
}

/* ---------- AWS AppSync Events ---------- */
// wss://{realtimeDomain}/event/realtime, subprotocols ["aws-appsync-event-ws", "header-<base64url(auth)>"].
// Channel namespace "runs" → channel "/runs/{runId}". Data frames carry the event as a JSON string.
export interface AppSyncConfig {
  httpDomain: string;
  realtimeDomain: string;
  auth: HeaderProvider;
}

export function appSyncAdapter(cfg: AppSyncConfig): BusAdapter {
  return {
    subscribe(channel, onMessage) {
      let ws: WebSocket | null = null;
      let closed = false;
      const id = crypto.randomUUID();
      void (async () => {
        const auth = { host: cfg.httpDomain, ...(await cfg.auth()) };
        if (closed) return;
        ws = new WebSocket(`wss://${cfg.realtimeDomain}/event/realtime`, ["aws-appsync-event-ws", `header-${b64url(JSON.stringify(auth))}`]);
        ws.onopen = () => ws?.send(JSON.stringify({ type: "connection_init" }));
        ws.onmessage = (m) => {
          const msg = safeParse(String(m.data)) as { type?: string; id?: string; event?: string } | null;
          if (!msg) return;
          if (msg.type === "connection_ack") ws?.send(JSON.stringify({ type: "subscribe", id, channel: `/${channel}`, authorization: auth }));
          else if (msg.type === "data" && msg.id === id && typeof msg.event === "string") onMessage(safeParse(msg.event));
        };
      })();
      return () => {
        closed = true;
        if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "unsubscribe", id }));
        ws?.close();
      };
    },
  };
}

export const envelopeOrNull = (x: unknown) => (isEnvelope(x) ? x : null);

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function b64url(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
