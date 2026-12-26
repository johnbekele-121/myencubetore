import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ScoreBar } from "../src/index.js";

describe("ScoreBar", () => {
  it("shows one decimal by default", () => {
    render(<ScoreBar value={7} label="Market score" />);
    expect(screen.getByRole("meter", { name: "Market score" })).toHaveAttribute("aria-valuenow", "7");
    expect(screen.getByText("7.0")).toBeInTheDocument();
  });

  it("shows the given value text instead of the default", () => {
    render(<ScoreBar value={7} label="Market score" valueText="7" />);
    expect(screen.getByText("7")).toBeInTheDocument();
    expect(screen.queryByText("7.0")).toBeNull();
  });

  it("hides the number when showValue is false", () => {
    render(<ScoreBar value={7} label="Market score" showValue={false} valueText="7" />);
    expect(screen.queryByText("7")).toBeNull();
  });
});
