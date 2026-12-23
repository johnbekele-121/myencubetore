import { describe, expect, it } from "vitest";
import { exactTime, relativeTime } from "./time";

const NOW = Date.parse("2026-06-15T12:00:00Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();

describe("relativeTime", () => {
  it("says just now under a minute", () => expect(relativeTime(ago(20_000), NOW)).toBe("just now"));
  it("uses minutes, hours and days", () => {
    expect(relativeTime(ago(5 * 60_000), NOW)).toBe("5 minutes ago");
    expect(relativeTime(ago(3 * 3_600_000), NOW)).toBe("3 hours ago");
    expect(relativeTime(ago(86_400_000), NOW)).toBe("yesterday");
  });
  it("uses months and years", () => {
    expect(relativeTime(ago(60 * 86_400_000), NOW)).toBe("2 months ago");
    expect(relativeTime(ago(800 * 86_400_000), NOW)).toBe("2 years ago");
  });
  it("handles the future", () => expect(relativeTime(new Date(NOW + 2 * 3_600_000).toISOString(), NOW)).toBe("in 2 hours"));
  it("returns a fallback for junk", () => expect(relativeTime("nope", NOW)).toBe("unknown time"));
});

describe("exactTime", () => {
  it("formats a valid date and blanks junk", () => {
    expect(exactTime("2026-06-15T12:00:00Z")).not.toBe("");
    expect(exactTime("nope")).toBe("");
  });
});
