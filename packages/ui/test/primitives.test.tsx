import { render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { Banner, Checkbox, Menu, SegmentedControl, Table, type TableColumn } from "../src/index.js";

type R = { id: string; name: string; n: number };
const rows: R[] = [
  { id: "a", name: "Alpha", n: 1 },
  { id: "b", name: "Beta", n: 2 },
  { id: "c", name: "Gamma", n: 3 },
];
const cols: TableColumn<R>[] = [
  { id: "name", header: "Name", cell: (r) => r.name, rowHeader: true },
  { id: "n", header: "Count", cell: (r) => r.n, numeric: true },
];

describe("Table row props", () => {
  it("puts anchor, click and aria-selected on the row", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(<Table label="T" columns={cols} rows={rows} rowKey={(r) => r.id} isSelected={(r) => r.id === "b"} rowProps={(r) => ({ anchor: `stage:${r.id}`, onClick: () => onClick(r.id) })} />);
    const row = screen.getByRole("row", { name: /Beta/ });
    expect(row).toHaveAttribute("data-anchor", "stage:b");
    expect(row).toHaveAttribute("aria-selected", "true");
    expect(row).toHaveAttribute("data-selected", "true");
    expect(screen.getByRole("row", { name: /Alpha/ })).toHaveAttribute("aria-selected", "false");
    await user.click(screen.getByRole("row", { name: /Alpha/ }));
    expect(onClick).toHaveBeenCalledWith("a");
  });
});

describe("Table selection", () => {
  function Harness({ initial = [] as string[] }) {
    const [sel, setSel] = useState<string[]>(initial);
    return <Table label="T" columns={cols} rows={rows} rowKey={(r) => r.id} selection={{ selected: sel, onChange: setSel, rowLabel: (r) => `Select ${r.name}` }} />;
  }
  it("toggles rows and shows an indeterminate select-all", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const all = screen.getByRole("checkbox", { name: "Select all rows" }) as HTMLInputElement;
    expect(all.indeterminate).toBe(false);
    await user.click(screen.getByRole("checkbox", { name: "Select Alpha" }));
    expect(all.indeterminate).toBe(true);
    expect(all.checked).toBe(false);
    expect(screen.getByRole("row", { name: /Alpha/ })).toHaveAttribute("aria-selected", "true");
  });
  it("select-all checks every row and a second click clears them", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const all = screen.getByRole("checkbox", { name: "Select all rows" }) as HTMLInputElement;
    await user.click(all);
    expect(all.checked).toBe(true);
    for (const n of ["Alpha", "Beta", "Gamma"]) expect(screen.getByRole("checkbox", { name: `Select ${n}` })).toBeChecked();
    await user.click(all);
    expect(screen.getByRole("checkbox", { name: "Select Beta" })).not.toBeChecked();
  });
  it("a row checkbox click does not trigger the row click", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(<Table label="T" columns={cols} rows={rows} rowKey={(r) => r.id} rowProps={() => ({ onClick })} selection={{ selected: [], onChange: () => {}, rowLabel: (r) => `Select ${r.name}` }} />);
    await user.click(screen.getByRole("checkbox", { name: "Select Alpha" }));
    expect(onClick).not.toHaveBeenCalled();
  });
});

describe("Table stack", () => {
  it("labels each cell once for the CSS card layout", () => {
    render(<Table label="T" columns={cols} rows={rows} rowKey={(r) => r.id} stack />);
    const row = screen.getByRole("row", { name: /Alpha/ });
    expect(row.querySelector('[data-label="Name"]')).toHaveTextContent("Alpha");
    expect(row.querySelector('[data-label="Count"]')).toHaveTextContent("1");
    expect(screen.getAllByText("Alpha")).toHaveLength(1);
    expect(screen.getByRole("table")).toHaveAttribute("data-stack", "true");
  });
  it("does not add labels without stack", () => {
    const { container } = render(<Table label="T" columns={cols} rows={rows} rowKey={(r) => r.id} />);
    expect(container.querySelector("[data-label]")).toBeNull();
  });
});

describe("Checkbox", () => {
  it("is a native checkbox that reports indeterminate", () => {
    render(<Checkbox aria-label="all" indeterminate onChange={() => {}} checked={false} />);
    const box = screen.getByRole("checkbox", { name: "all" }) as HTMLInputElement;
    expect(box.type).toBe("checkbox");
    expect(box.indeterminate).toBe(true);
  });
  it("renders a label and toggles", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Checkbox label="Agree" onChange={onChange} />);
    await user.click(screen.getByLabelText("Agree"));
    expect(onChange).toHaveBeenCalled();
  });
  it("forwards data-anchor", () => {
    render(<Checkbox aria-label="x" data-anchor="btn:x" readOnly />);
    expect(screen.getByRole("checkbox")).toHaveAttribute("data-anchor", "btn:x");
  });
});

describe("SegmentedControl", () => {
  const options = [
    { id: "a", label: "One", anchor: "tab:one" },
    { id: "b", label: "Two", anchor: "tab:two" },
    { id: "c", label: "Three", disabled: true },
    { id: "d", label: "Four" },
  ];
  function Harness() {
    const [v, setV] = useState("a");
    return <SegmentedControl label="Mode" options={options} value={v} onChange={setV} />;
  }
  it("exposes radiogroup semantics, anchors and a single tab stop", () => {
    render(<Harness />);
    expect(screen.getByRole("radiogroup", { name: "Mode" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "One" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("radio", { name: "Two" })).toHaveAttribute("data-anchor", "tab:two");
    expect(screen.getByRole("radio", { name: "Two" })).toHaveAttribute("tabindex", "-1");
  });
  it("arrow keys select and focus, skipping disabled, wrapping", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    screen.getByRole("radio", { name: "One" }).focus();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("radio", { name: "Two" })).toHaveFocus();
    expect(screen.getByRole("radio", { name: "Two" })).toHaveAttribute("aria-checked", "true");
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("radio", { name: "Four" })).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("radio", { name: "One" })).toHaveFocus();
    await user.keyboard("{ArrowLeft}");
    expect(screen.getByRole("radio", { name: "Four" })).toHaveFocus();
    await user.keyboard("{Home}");
    expect(screen.getByRole("radio", { name: "One" })).toHaveFocus();
  });
});

describe("Banner", () => {
  it("uses status for info and success, alert for warn and danger", () => {
    const { rerender } = render(<Banner tone="info">Heads up</Banner>);
    expect(screen.getByRole("status")).toHaveTextContent("Heads up");
    rerender(<Banner tone="success">Done</Banner>);
    expect(screen.getByRole("status")).toHaveTextContent("Done");
    rerender(<Banner tone="warn">Careful</Banner>);
    expect(screen.getByRole("alert")).toHaveAttribute("data-tone", "warn");
    rerender(<Banner tone="danger">Broke</Banner>);
    expect(screen.getByRole("alert")).toHaveAttribute("data-tone", "danger");
  });
  it("renders icon, title, action and anchor", () => {
    const { container } = render(<Banner tone="warn" title="Stale" action={<button type="button">Fix</button>} anchor="btn:x">Body</Banner>);
    expect(container.querySelector("svg")).not.toBeNull();
    expect(screen.getByText("Stale")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Fix" })).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveAttribute("data-anchor", "btn:x");
  });
});

describe("Menu multi-select", () => {
  function Harness() {
    const [on, setOn] = useState<string[]>(["a"]);
    const toggle = (id: string) => setOn((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));
    return <Menu label="Personas" closeOnSelect={false} items={["a", "b", "c"].map((id) => ({ id, label: id.toUpperCase(), checked: on.includes(id), onSelect: () => toggle(id) }))} />;
  }
  it("stays open while toggling menuitemcheckbox items", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole("button", { name: /Personas/ }));
    const menu = screen.getByRole("menu");
    const a = within(menu).getByRole("menuitemcheckbox", { name: "A" });
    const b = within(menu).getByRole("menuitemcheckbox", { name: "B" });
    expect(a).toHaveAttribute("aria-checked", "true");
    expect(b).toHaveAttribute("aria-checked", "false");
    await user.click(b);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(screen.getByRole("menuitemcheckbox", { name: "B" })).toHaveAttribute("aria-checked", "true");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
  });
  it("still closes on select by default and uses plain menuitem", async () => {
    const user = userEvent.setup();
    render(<Menu label="Actions" items={[{ id: "x", label: "Do", onSelect: () => {} }]} />);
    await user.click(screen.getByRole("button", { name: /Actions/ }));
    await user.click(screen.getByRole("menuitem", { name: "Do" }));
    expect(screen.queryByRole("menu")).toBeNull();
  });
});
