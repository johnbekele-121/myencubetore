import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { ConfirmDialog, Drawer, Menu, Tooltip, Button } from "../src/index.js";

describe("Dialog (native element)", () => {
  it("renders a real <dialog> that is open", async () => {
    const user = userEvent.setup();
    function Host() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button onClick={() => setOpen(true)}>Open</button>
          <ConfirmDialog open={open} title="Delete it" description="This cannot be undone." confirmLabel="Delete" tone="danger" onCancel={() => setOpen(false)} onConfirm={() => setOpen(false)} />
        </>
      );
    }
    render(<Host />);
    await user.click(screen.getByRole("button", { name: "Open" }));
    const dlg = screen.getByRole("dialog", { name: "Delete it" });
    expect(dlg.tagName).toBe("DIALOG");
    expect(dlg).toHaveAttribute("open");
    expect(dlg).toHaveAccessibleDescription("This cannot be undone.");
  });
});

describe("ConfirmDialog", () => {
  function Host({ onConfirm }: { onConfirm: () => void }) {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button onClick={() => setOpen(true)}>Open</button>
        <ConfirmDialog
          open={open}
          title="Remove fact"
          confirmLabel="Remove fact"
          tone="danger"
          onCancel={() => setOpen(false)}
          onConfirm={() => {
            onConfirm();
            setOpen(false);
          }}
        />
      </>
    );
  }

  it("focuses Cancel first, Esc cancels without confirming, focus returns", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    render(<Host onConfirm={onConfirm} />);
    const opener = screen.getByRole("button", { name: "Open" });
    await user.click(opener);
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(opener).toHaveFocus();
  });

  it("confirms only through the confirm button, and the backdrop does nothing", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    render(<Host onConfirm={onConfirm} />);
    await user.click(screen.getByRole("button", { name: "Open" }));
    await user.click(screen.getByRole("dialog"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Remove fact" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("Drawer", () => {
  it("opens as a dialog on the requested side, closes with Esc or the close button, returns focus", async () => {
    const user = userEvent.setup();
    function Host() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button onClick={() => setOpen(true)}>Open drawer</button>
          <Drawer open={open} onClose={() => setOpen(false)} title="Details" side="bottom">
            <p>body</p>
          </Drawer>
        </>
      );
    }
    render(<Host />);
    const opener = screen.getByRole("button", { name: "Open drawer" });
    await user.click(opener);
    const dlg = screen.getByRole("dialog", { name: "Details" });
    expect(dlg).toHaveAttribute("data-side", "bottom");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(opener).toHaveFocus();
    await user.click(opener);
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("Menu", () => {
  function setup() {
    const picked: string[] = [];
    const user = userEvent.setup();
    render(
      <Menu
        label="Row actions"
        items={[
          { id: "a", label: "Edit", onSelect: () => picked.push("a") },
          { id: "b", label: "Disabled", disabled: true, onSelect: () => picked.push("b") },
          { id: "c", label: "Delete", tone: "danger", onSelect: () => picked.push("c") },
        ]}
      />,
    );
    return { user, picked, trigger: screen.getByRole("button", { name: "Row actions" }) };
  }

  it("opens with ArrowDown, moves with arrows (skipping disabled), wraps, Home/End", async () => {
    const { user, trigger } = setup();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    trigger.focus();
    await user.keyboard("{ArrowDown}");
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    const item = (n: string) => screen.getByRole("menuitem", { name: n });
    expect(item("Edit")).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(item("Delete")).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(item("Edit")).toHaveFocus();
    await user.keyboard("{End}");
    expect(item("Delete")).toHaveFocus();
    await user.keyboard("{Home}");
    expect(item("Edit")).toHaveFocus();
  });

  it("ArrowUp opens on the last item, Esc closes and returns focus to the trigger", async () => {
    const { user, trigger } = setup();
    trigger.focus();
    await user.keyboard("{ArrowUp}");
    expect(screen.getByRole("menuitem", { name: "Delete" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it("selects with Enter, ignores disabled items, closes on outside click", async () => {
    const { user, picked, trigger } = setup();
    await user.click(trigger);
    await user.click(screen.getByRole("menuitem", { name: "Disabled" }));
    expect(picked).toEqual([]);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    await user.keyboard("{Enter}");
    expect(picked).toEqual([]);
    await user.click(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
    await user.click(trigger);
    await user.keyboard("{Enter}");
    expect(picked).toEqual(["a"]);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger).toHaveFocus();
  });
});

describe("Tooltip", () => {
  it("describes the trigger by the tooltip text and Esc hides it", async () => {
    const user = userEvent.setup();
    render(
      <Tooltip content="Re-run the agents">
        <Button>Rerun</Button>
      </Tooltip>,
    );
    const btn = screen.getByRole("button", { name: "Rerun" });
    expect(btn).toHaveAccessibleDescription("Re-run the agents");
    expect(screen.getByRole("tooltip", { hidden: true })).toHaveTextContent("Re-run the agents");
    btn.focus();
    await user.keyboard("{Escape}");
    expect(btn.closest(".mye-tip")).toHaveAttribute("data-dismissed", "true");
  });
});
