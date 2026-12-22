import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { Tabs } from "../src/index.js";

const items = [
  { id: "a", label: "Alpha", content: <p>panel a</p> },
  { id: "b", label: "Beta", content: <p>panel b</p> },
  { id: "c", label: "Gamma", disabled: true, content: <p>panel c</p> },
  { id: "d", label: "Delta", content: <p>panel d</p> },
];

describe("Tabs", () => {
  it("moves with arrow keys, skips disabled tabs, wraps, supports Home/End", async () => {
    const user = userEvent.setup();
    render(<Tabs label="Sections" items={items} />);
    const tab = (n: string) => screen.getByRole("tab", { name: n });
    expect(tab("Alpha")).toHaveAttribute("aria-selected", "true");
    expect(tab("Beta")).toHaveAttribute("tabindex", "-1");
    tab("Alpha").focus();
    await user.keyboard("{ArrowRight}");
    expect(tab("Beta")).toHaveFocus();
    expect(screen.getByRole("tabpanel")).toHaveTextContent("panel b");
    await user.keyboard("{ArrowRight}");
    expect(tab("Delta")).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(tab("Alpha")).toHaveFocus();
    await user.keyboard("{ArrowLeft}");
    expect(tab("Delta")).toHaveFocus();
    await user.keyboard("{Home}");
    expect(tab("Alpha")).toHaveFocus();
    await user.keyboard("{End}");
    expect(tab("Delta")).toHaveAttribute("aria-selected", "true");
  });

  it("works controlled and reports changes", async () => {
    const user = userEvent.setup();
    const seen: string[] = [];
    function Host() {
      const [v, setV] = useState("a");
      return <Tabs label="Sections" items={items} value={v} onChange={(id) => (seen.push(id), setV(id))} />;
    }
    render(<Host />);
    await user.click(screen.getByRole("tab", { name: "Beta" }));
    expect(seen).toEqual(["b"]);
    expect(screen.getByRole("tabpanel")).toHaveTextContent("panel b");
    expect(screen.getByRole("tab", { name: "Gamma" })).toBeDisabled();
  });
});
