import { render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Badge, Breadcrumbs, Chip, DataList, Field, Icon, Input, NavItem, NavSection, PageHeader, Pill, Select, Skeleton, Stat, StatusDot, Table, Textarea, Toolbar, type TableColumn } from "../src/index.js";

interface Row {
  id: string;
  name: string;
  score: number;
}
const columns: TableColumn<Row>[] = [
  { id: "name", header: "Name", cell: (r) => r.name, rowHeader: true, sortable: true },
  { id: "score", header: "Score", cell: (r) => r.score.toFixed(1), numeric: true, sortable: true },
];

describe("Table", () => {
  it("renders rows with row headers and numeric alignment", () => {
    render(<Table label="Ideas" columns={columns} rows={[{ id: "1", name: "Alpha", score: 6.54 }]} rowKey={(r) => r.id} />);
    expect(screen.getByRole("region", { name: "Ideas" })).toHaveAttribute("tabindex", "0");
    expect(screen.getByRole("rowheader", { name: "Alpha" })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "6.5" })).toHaveAttribute("data-numeric", "true");
  });

  it("shows one empty row spanning all columns", () => {
    render(<Table label="Ideas" columns={columns} rows={[]} rowKey={(r) => r.id} empty="No ideas yet" />);
    const cell = screen.getByRole("cell", { name: "No ideas yet" });
    expect(cell).toHaveAttribute("colspan", "2");
    expect(screen.getAllByRole("row")).toHaveLength(2);
  });

  it("exposes sort state and reports header clicks", async () => {
    const user = userEvent.setup();
    const onSort = vi.fn();
    render(<Table label="Ideas" columns={columns} rows={[]} rowKey={(r) => r.id} sort={{ id: "score", dir: "desc" }} onSort={onSort} />);
    expect(screen.getByRole("columnheader", { name: "Score" })).toHaveAttribute("aria-sort", "descending");
    expect(screen.getByRole("columnheader", { name: "Name" })).toHaveAttribute("aria-sort", "none");
    await user.click(within(screen.getByRole("columnheader", { name: "Name" })).getByRole("button"));
    expect(onSort).toHaveBeenCalledWith("name");
  });
});

describe("Field", () => {
  it("links label, hint and error to the control", () => {
    render(
      <Field label="Budget" hint="In dollars" error="Enter a number" required>
        <Input />
      </Field>,
    );
    const input = screen.getByLabelText(/Budget/);
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAttribute("aria-required", "true");
    expect(input).toHaveAccessibleDescription("In dollars Enter a number");
    expect(screen.getByRole("alert")).toHaveTextContent("Enter a number");
  });

  it("has no invalid state without an error, works with Textarea and Select, keeps an explicit id", () => {
    render(
      <>
        <Field label="Notes">
          <Textarea id="notes" />
        </Field>
        <Field label="Tier">
          <Select>
            <option>One</option>
          </Select>
        </Field>
      </>,
    );
    expect(screen.getByLabelText("Notes")).toHaveAttribute("id", "notes");
    expect(screen.getByLabelText("Notes")).not.toHaveAttribute("aria-invalid");
    expect(screen.getByRole("combobox", { name: "Tier" })).toBeInTheDocument();
  });
});

describe("Page structure", () => {
  it("PageHeader renders title as h1 with description, actions and breadcrumbs", () => {
    render(<PageHeader title="Report" description="Version 3" actions={<button>Approve</button>} breadcrumbs={<Breadcrumbs items={[{ label: "Ideas", href: "/" }, { label: "Report" }]} />} />);
    expect(screen.getByRole("heading", { level: 1, name: "Report" })).toBeInTheDocument();
    expect(screen.getByText("Version 3")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve" })).toBeInTheDocument();
  });

  it("Breadcrumbs marks the last item as the current page and links the others", () => {
    render(<Breadcrumbs items={[{ label: "Ideas", href: "/" }, { label: "Alpha", href: "/a" }, { label: "Report" }]} />);
    expect(screen.getByRole("link", { name: "Ideas" })).toHaveAttribute("href", "/");
    expect(screen.queryByRole("link", { name: "Report" })).toBeNull();
    expect(screen.getByText("Report").closest("li")).toHaveAttribute("aria-current", "page");
  });

  it("NavItem sets aria-current on the active item and renders a custom component", () => {
    function Custom({ children, ...p }: { children?: React.ReactNode }) {
      return (
        <button data-custom {...p}>
          {children}
        </button>
      );
    }
    render(
      <NavSection label="Idea">
        <NavItem href="/report" active icon="stages" badge="3">
          Report
        </NavItem>
        <NavItem component={Custom}>Versions</NavItem>
      </NavSection>,
    );
    expect(screen.getByRole("navigation", { name: "Idea" })).toBeInTheDocument();
    const active = screen.getByRole("link", { name: /Report/ });
    expect(active).toHaveAttribute("aria-current", "page");
    expect(active).toHaveTextContent("3");
    expect(screen.getByRole("button", { name: "Versions" })).not.toHaveAttribute("aria-current");
  });
});

describe("Small primitives", () => {
  it("StatusDot keeps the label as the accessible text and hides the dot", () => {
    const { container } = render(<StatusDot tone="good">Approved</StatusDot>);
    expect(screen.getByText("Approved")).toBeInTheDocument();
    expect(container.querySelector(".mye-status-dot")).toHaveAttribute("aria-hidden", "true");
  });

  it("Stat shows label, value and delta; DataList pairs terms with values", () => {
    render(
      <>
        <Stat label="Overall" value="6.5" delta="+0.4 vs v3" tone="good" />
        <DataList items={[{ label: "Stage", value: "Diligence" }]} />
      </>,
    );
    expect(screen.getByText("+0.4 vs v3")).toHaveAttribute("data-tone", "good");
    expect(screen.getByText("Stage").tagName).toBe("DT");
    expect(screen.getByText("Diligence").tagName).toBe("DD");
  });

  it("Chip toggles via aria-pressed; Badge and Pill render status text", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(
      <>
        <Chip selected onClick={onClick}>
          Cited
        </Chip>
        <Badge tone="warn">Blocked</Badge>
        <Pill>Legacy</Pill>
      </>,
    );
    await user.click(screen.getByRole("button", { name: "Cited" }));
    expect(onClick).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Cited" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("Blocked")).toHaveAttribute("data-tone", "warn");
    expect(screen.getByText("Legacy")).toHaveClass("mye-badge");
  });

  it("Toolbar is a named group; Skeleton and Icon are hidden from assistive tech unless labelled", () => {
    const { container } = render(
      <>
        <Toolbar label="Filters">
          <button>One</button>
        </Toolbar>
        <Skeleton lines={3} />
        <Icon name="search" />
        <Icon name="check" label="Done" />
      </>,
    );
    expect(screen.getByRole("group", { name: "Filters" })).toBeInTheDocument();
    expect(container.querySelectorAll(".mye-skeleton")).toHaveLength(3);
    expect(container.querySelector(".mye-skeleton-group")).toHaveAttribute("aria-hidden", "true");
    expect(container.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByRole("img", { name: "Done" })).toBeInTheDocument();
  });
});
