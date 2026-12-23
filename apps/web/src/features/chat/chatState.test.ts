import type { ChatMessage } from "@mye/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { chatReducer, initChatState, type ChatState, type Turn } from "./chatState";

const turn: Turn = { turnId: "t1", sessionId: "s1", scope: "idea-a", mode: "chat", sent: "hello", settled: false };
const start = (): ChatState => initChatState({ sessionParam: "", routeScope: "idea-a" });

beforeEach(() => sessionStorage.clear());

describe("chatReducer", () => {
  it("starts from the URL session when given", () => {
    expect(initChatState({ sessionParam: "s9", routeScope: "idea-a" }).sessions).toEqual({ "idea-a": "s9" });
  });
  it("accepts a turn, then settles it, announcing start and completion only", () => {
    let s = chatReducer(start(), { type: "turn-accepted", turn });
    expect(s.sessions["idea-a"]).toBe("s1");
    expect(s.announcement).toBe("The assistant is responding.");
    s = chatReducer(s, { type: "turn-settled", turnId: "other" });
    expect(s.turn?.settled).toBe(false);
    s = chatReducer(s, { type: "turn-settled", turnId: "t1" });
    expect(s.turn?.settled).toBe(true);
    expect(s.announcement).toBe("Response complete.");
  });
  it("drops a settled turn when the scope changes but keeps a live one", () => {
    const live = chatReducer(start(), { type: "turn-accepted", turn });
    expect(chatReducer(live, { type: "scope-changed" }).turn).not.toBeNull();
    const settled = chatReducer(live, { type: "turn-settled", turnId: "t1" });
    expect(chatReducer(settled, { type: "scope-changed" }).turn).toBeNull();
  });
  it("picking a session clears the turn; an empty id means a new session", () => {
    let s = chatReducer(start(), { type: "turn-accepted", turn });
    s = chatReducer(s, { type: "session-picked", scope: "idea-a", id: "s2" });
    expect(s.turn).toBeNull();
    expect(s.sessions["idea-a"]).toBe("s2");
    s = chatReducer(s, { type: "session-picked", scope: "idea-a", id: "" });
    expect(s.sessions).toEqual({});
  });
  it("applies URL session changes", () => {
    let s = chatReducer(start(), { type: "url-session", scope: "idea-a", param: "s3" });
    expect(s.sessions).toEqual({ "idea-a": "s3" });
    s = chatReducer(s, { type: "url-session", scope: "idea-a", param: "" });
    expect(s.sessions).toEqual({});
  });
  it("tracks load results", () => {
    let s = chatReducer(start(), { type: "load-failed", error: "nope" });
    expect(s.loadError).toBe("nope");
    s = chatReducer(s, { type: "messages-loaded", messages: [] });
    expect(s.loadError).toBeUndefined();
  });

  const m = (id: string, role: "user" | "assistant", content: string) => ({ id, role, content }) as unknown as ChatMessage;
  const saved = [m("m1", "user", "hi"), m("m2", "assistant", "reply")];

  it("stream finishes first, then the reload: one step swaps live for saved, no duplicates", () => {
    let s = chatReducer(start(), { type: "turn-accepted", turn });
    // run is terminal but nothing reloaded yet: still live, no saved copy of the reply
    expect(s.messages).toEqual([]);
    s = chatReducer(s, { type: "turn-reloaded", turnId: "t1", messages: saved });
    expect(s.turn?.settled).toBe(true);
    expect(s.messages.map((x) => x.id)).toEqual(["m1", "m2"]);
  });
  it("reload lands before the stream ends: replaces, never appends, and the live turn is not settled by a foreign reload", () => {
    let s = chatReducer(start(), { type: "turn-accepted", turn });
    s = chatReducer(s, { type: "messages-loaded", messages: saved });
    s = chatReducer(s, { type: "messages-loaded", messages: saved });
    expect(s.messages).toHaveLength(2);
    expect(s.turn?.settled).toBe(false);
    s = chatReducer(s, { type: "turn-reloaded", turnId: "t1", messages: saved });
    expect(s.messages).toHaveLength(2);
    expect(s.turn?.settled).toBe(true);
  });
  it("is idempotent by message id and ignores a stale turn id for settling", () => {
    let s = chatReducer(start(), { type: "turn-accepted", turn });
    s = chatReducer(s, { type: "turn-reloaded", turnId: "old", messages: [...saved, saved[1]!] });
    expect(s.messages).toHaveLength(2);
    expect(s.turn?.settled).toBe(false);
  });
});
