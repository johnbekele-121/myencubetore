import { describe, expect, it } from "vitest";
import { ANCHOR_PATTERN, anchor, isAnchor, parseAnchor } from "../src/anchors.js";
import { schemas } from "../src/schemas.js";
import { isKnownEvent } from "../src/events.js";

describe("anchors", () => {
  it("matches the ui-action schema pattern exactly", () => {
    expect(schemas.uiAction.properties.anchor.pattern).toBe(ANCHOR_PATTERN);
  });
  it("builds and parses", () => {
    expect(anchor("finding", "compliance", 0)).toBe("finding:compliance:0");
    expect(parseAnchor("scn:market:PL")).toEqual({ area: "scn", id: "market", sub: "PL" });
    expect(anchor("intake", "q1", "other")).toBe("intake:q1:other");
    expect(parseAnchor("intake:q2:small_team")).toEqual({ area: "intake", id: "q2", sub: "small_team" });
    expect(isAnchor("css:.btn")).toBe(false);
    expect(() => anchor("dim", "bad id")).toThrow();
  });
  it("tolerates unknown event types", () => {
    expect(isKnownEvent({ type: "text.delta" })).toBe(true);
    expect(isKnownEvent({ type: "future.thing" })).toBe(false);
  });
});

describe("runs schema", () => {
  it("registers every runs $def", () => {
    expect(Object.keys(schemas.runs.$defs).sort()).toEqual(
      ["InternalEventBatch", "RejectedPatch", "RunCreateRequest", "RunStartRequest", "RunStartResponse", "RunStatus"],
    );
  });
});
