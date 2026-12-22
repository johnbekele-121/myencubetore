import { describe, expect, it } from "vitest";
import { createChatApp } from "../src/index.js";

describe("chat placeholder", () => {
  it("answers /v1/chat/health", async () => {
    const res = await createChatApp().request("/v1/chat/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});
