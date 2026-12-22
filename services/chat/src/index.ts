import { Hono } from "hono";

/**
 * Chat shell mounted by the Node server under /v1/chat. Placeholder until phase 5
 * (chat turns over SSE, mode router: chat, agent, multi, nav, computer).
 */
export function createChatApp() {
  const app = new Hono();
  app.get("/v1/chat/health", (c) => c.json({ ok: true }));
  return app;
}
