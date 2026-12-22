import { describe, expect, it } from "vitest";
import { SseParser } from "../src/sse.js";

describe("SseParser", () => {
  it("parses messages split across chunks, ignores comments", () => {
    const p = new SseParser();
    expect(p.feed(": hb\n\nid: 3\nevent: te")).toEqual([]);
    expect(p.feed("xt.delta\ndata: {\"a\":1}\n\n")).toEqual([{ id: "3", event: "text.delta", data: '{"a":1}' }]);
  });
  it("handles CRLF and multi-line data", () => {
    const p = new SseParser();
    expect(p.feed("data: a\r\ndata: b\r\n\r\n")).toEqual([{ event: "message", data: "a\nb" }]);
  });
});
