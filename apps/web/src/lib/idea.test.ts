import { describe, expect, it } from "vitest";
import { ideaTitle, shortRaw } from "./idea";

describe("ideaTitle", () => {
  it("prefers the digested title", () => {
    expect(ideaTitle({ raw: "rent cargo bikse to courirs", title: "Cargo-bike rental" })).toBe("Cargo-bike rental");
  });
  it("falls back to the first non-empty raw line, collapsed and truncated", () => {
    expect(ideaTitle({ raw: "\n  an   idea\nsecond line" })).toBe("an idea");
    const long = "word ".repeat(30);
    const t = ideaTitle({ raw: long }, 20);
    expect(t.length).toBeLessThanOrEqual(20);
    expect(t.endsWith("…")).toBe(true);
  });
  it("ignores a blank title and handles missing ideas", () => {
    expect(ideaTitle({ raw: "Some raw idea", title: "   " })).toBe("Some raw idea");
    expect(ideaTitle(undefined)).toBe("Untitled idea");
    expect(shortRaw("")).toBe("Untitled idea");
  });
});
