// Test helpers: a routed fake fetch (for createApi) and an SSE response builder (for subscribeRun).
import type { RunEvent } from "@mye/contracts";

export type Handler = ((req: { url: URL; method: string; body: unknown }) => unknown) | object;

export const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Keys are `METHOD /path` (query ignored). Non-Response return values become 200 JSON. Unmatched => 404 {error}. */
export function mockFetch(routes: Record<string, Handler>): typeof fetch & { calls: { method: string; url: string; body: unknown }[] } {
  const calls: { method: string; url: string; body: unknown }[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, url: url.pathname + url.search, body });
    const h = routes[`${method} ${url.pathname}`];
    if (!h) return json({ error: `no mock for ${method} ${url.pathname}` }, 404);
    const out = typeof h === "function" ? await h({ url, method, body }) : h;
    return out instanceof Response ? out : json(out);
  }) as typeof fetch & { calls: typeof calls };
  fn.calls = calls;
  return fn;
}

/** text/event-stream body for the given events (optionally split in chunks). */
export function sseResponse(events: RunEvent[]): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const e of events) c.enqueue(enc.encode(`id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`));
      c.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}
