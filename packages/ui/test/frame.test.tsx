import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AppFrame } from "../src/index.js";

describe("AppFrame", () => {
  it("renders sidebar, topbar and main slots with a skip link; scrim only when the sidebar is open", () => {
    const { rerender } = render(
      <AppFrame sidebar={<p>side</p>} topbar={<p>top</p>}>
        <p>content</p>
      </AppFrame>,
    );
    expect(screen.getByRole("link", { name: "Skip to content" })).toHaveAttribute("href", "#main");
    expect(screen.getByRole("complementary", { name: "Sidebar" })).toHaveTextContent("side");
    expect(screen.getByRole("main")).toHaveTextContent("content");
    expect(screen.queryByRole("button", { name: "Close sidebar" })).toBeNull();
    rerender(
      <AppFrame sidebar={<p>side</p>} topbar={<p>top</p>} sidebarOpen onSidebarClose={() => undefined}>
        <p>content</p>
      </AppFrame>,
    );
    expect(screen.getByRole("button", { name: "Close sidebar" })).toBeInTheDocument();
  });
});
