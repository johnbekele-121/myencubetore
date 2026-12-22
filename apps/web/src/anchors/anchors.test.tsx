import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { ANCHOR_AREAS, ANCHOR_RE } from "@mye/contracts";
import { describe, expect, it } from "vitest";
import { AppRoutes } from "../app/routes";
import { STAGE_NAV, TOP_NAV } from "../app/nav";
import { anchorProps, ANCHOR_REGISTRY, SHELL_ANCHORS, useAnchor } from "./index";

const anchorsIn = (root: ParentNode) => Array.from(root.querySelectorAll("[data-anchor]")).map((el) => el.getAttribute("data-anchor") ?? "");

describe("anchors", () => {
  it("builds valid anchors and rejects invalid ones in dev/test", () => {
    expect(anchorProps("btn", "new-idea")).toEqual({ "data-anchor": "btn:new-idea" });
    expect(anchorProps("scn", "market", "US")).toEqual({ "data-anchor": "scn:market:US" });
    expect(() => anchorProps("btn", "has space")).toThrow(/invalid anchor/);
    expect(() => anchorProps("btn", "a", "b:c")).toThrow(/invalid anchor/);
  });

  it("useAnchor spreads onto elements", () => {
    function Probe() {
      return <button {...useAnchor("persona", "market")}>x</button>;
    }
    render(<Probe />);
    expect(screen.getByRole("button")).toHaveAttribute("data-anchor", "persona:market");
  });

  it("registry only uses known areas, and shell anchors match the pattern", () => {
    for (const area of Object.keys(ANCHOR_REGISTRY)) expect(ANCHOR_AREAS).toContain(area);
    for (const group of Object.values(SHELL_ANCHORS)) for (const a of Object.values(group)) expect(a).toMatch(ANCHOR_RE);
  });

  it("every anchor rendered by the shell matches ANCHOR_RE and covers all nav items", async () => {
    const { container } = render(
      <MemoryRouter initialEntries={["/ideas/example-idea/desk"]}>
        <AppRoutes />
      </MemoryRouter>,
    );
    await screen.findByRole("heading", { name: "Agent desk" });
    const found = anchorsIn(container);
    expect(found.length).toBe(STAGE_NAV.length + TOP_NAV.length + 1) // + btn:open-chat;
    for (const a of found) expect(a).toMatch(ANCHOR_RE);
    for (const item of [...STAGE_NAV, ...TOP_NAV]) {
      expect(found).toContain(`${item.area}:${item.id}`);
      expect((SHELL_ANCHORS[item.area] as Record<string, string>)[item.id]).toBe(`${item.area}:${item.id}`);
    }
  });
});
