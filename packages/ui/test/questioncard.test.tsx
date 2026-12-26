import { render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { QuestionCard, type QuestionCardProps, type QuestionValue } from "../src/index.js";

const OPTIONS = [
  { value: "o1", label: "Couriers", description: "People who deliver parcels" },
  { value: "o2", label: "Shops" },
  { value: "unknown", label: "I don't know yet" },
];

function Harness(props: Partial<QuestionCardProps> & { start?: QuestionValue; onValue?: (v: QuestionValue) => void }) {
  const { start, onValue, ...rest } = props;
  const [v, setV] = useState<QuestionValue>(start ?? { selected: [], text: "" });
  return (
    <QuestionCard
      question="Who is the first customer?"
      kind="single"
      options={OPTIONS}
      selected={v.selected}
      text={v.text}
      onChange={(n) => {
        setV(n);
        onValue?.(n);
      }}
      {...rest}
    />
  );
}

describe("QuestionCard single", () => {
  it("is a named radio group; choosing selects one and clears typed text", async () => {
    const user = userEvent.setup();
    const seen = vi.fn();
    render(<Harness allowOther start={{ selected: [], text: "Cafes" }} onValue={seen} />);
    const group = screen.getByRole("radiogroup", { name: "Who is the first customer?" });
    expect(within(group).getAllByRole("radio")).toHaveLength(3);
    await user.click(screen.getByRole("radio", { name: /Couriers/ }));
    expect(screen.getByRole("radio", { name: /Couriers/ })).toBeChecked();
    expect(seen).toHaveBeenLastCalledWith({ selected: ["o1"], text: "" });
    await user.click(screen.getByRole("radio", { name: "Shops" }));
    expect(screen.getByRole("radio", { name: /Couriers/ })).not.toBeChecked();
    expect(screen.getByLabelText("Other")).toHaveValue("");
  });

  it("typing in Other deselects the option", async () => {
    const user = userEvent.setup();
    const seen = vi.fn();
    render(<Harness allowOther start={{ selected: ["o2"], text: "" }} onValue={seen} />);
    await user.type(screen.getByLabelText("Other"), "Bakeries");
    expect(seen).toHaveBeenLastCalledWith({ selected: [], text: "Bakeries" });
    expect(screen.getByRole("radio", { name: "Shops" })).not.toBeChecked();
  });

  it("links the description to the option and shows the why line", () => {
    render(<Harness why="It decides who we interview." />);
    expect(screen.getByRole("radio", { name: /Couriers/ })).toHaveAccessibleDescription("People who deliver parcels");
    expect(screen.getByText("It decides who we interview.")).toBeInTheDocument();
  });

  it("has no free-text field unless allowed", () => {
    render(<Harness />);
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("supports the keyboard: Tab to the group, arrows move, Space selects", async () => {
    const user = userEvent.setup();
    render(<Harness allowOther />);
    await user.tab();
    expect(screen.getByRole("radio", { name: /Couriers/ })).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("radio", { name: "Shops" })).toBeChecked();
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("radio", { name: "I don't know yet" })).toBeChecked();
  });

  it("records the unknown option like any other", async () => {
    const user = userEvent.setup();
    const seen = vi.fn();
    render(<Harness onValue={seen} />);
    await user.click(screen.getByRole("radio", { name: "I don't know yet" }));
    expect(seen).toHaveBeenLastCalledWith({ selected: ["unknown"], text: "" });
  });
});

describe("QuestionCard multi", () => {
  it("is a group of checkboxes that toggle and keep typed text", async () => {
    const user = userEvent.setup();
    const seen = vi.fn();
    render(<Harness kind="multi" allowOther onValue={seen} />);
    const group = screen.getByRole("group", { name: "Who is the first customer?" });
    expect(within(group).getAllByRole("checkbox")).toHaveLength(3);
    await user.click(screen.getByRole("checkbox", { name: /Couriers/ }));
    await user.click(screen.getByRole("checkbox", { name: "Shops" }));
    await user.type(screen.getByLabelText("Other"), "Ok");
    expect(seen).toHaveBeenLastCalledWith({ selected: ["o1", "o2"], text: "Ok" });
    await user.click(screen.getByRole("checkbox", { name: /Couriers/ }));
    expect(seen).toHaveBeenLastCalledWith({ selected: ["o2"], text: "Ok" });
  });

  it("Space toggles the focused checkbox", async () => {
    const user = userEvent.setup();
    render(<Harness kind="multi" />);
    await user.tab();
    await user.keyboard(" ");
    expect(screen.getByRole("checkbox", { name: /Couriers/ })).toBeChecked();
  });
});

describe("QuestionCard text", () => {
  it("shows the free-text answer and works without options", async () => {
    const user = userEvent.setup();
    const seen = vi.fn();
    render(<Harness kind="text" options={[]} onValue={seen} />);
    expect(screen.queryByRole("radio")).toBeNull();
    await user.type(screen.getByLabelText("Your answer"), "Hi");
    expect(seen).toHaveBeenLastCalledWith({ selected: [], text: "Hi" });
  });

  it("offers options as suggestions", async () => {
    const user = userEvent.setup();
    render(<Harness kind="text" />);
    await user.click(screen.getByRole("radio", { name: "Shops" }));
    expect(screen.getByRole("radio", { name: "Shops" })).toBeChecked();
  });
});

describe("QuestionCard otherFirst", () => {
  const only = [{ value: "unknown", label: "I don't know yet" }];

  it("puts the free-text field before the options, typing clears the choice and choosing clears the text", async () => {
    const user = userEvent.setup();
    render(<Harness options={only} allowOther otherFirst otherLabel="Your answer" />);
    const input = screen.getByLabelText("Your answer");
    const radio = screen.getByRole("radio", { name: "I don't know yet" });
    expect(input.compareDocumentPosition(radio) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.click(radio);
    expect(radio).toBeChecked();
    await user.type(input, "Pilot");
    expect(radio).not.toBeChecked();
    await user.click(radio);
    expect(input).toHaveValue("");
  });

  it("keyboard: Tab reaches the field first, then the choice, Space selects it", async () => {
    const user = userEvent.setup();
    render(<Harness options={only} allowOther otherFirst />);
    await user.tab();
    expect(screen.getByRole("textbox")).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("radio")).toHaveFocus();
    await user.keyboard(" ");
    expect(screen.getByRole("radio")).toBeChecked();
  });
});

describe("QuestionCard answered", () => {
  it("collapses to the question, the chosen labels and Edit", async () => {
    const user = userEvent.setup();
    const onEdit = vi.fn();
    render(<Harness answered onEdit={onEdit} kind="multi" start={{ selected: ["o1", "o2"], text: "Cafes" }} />);
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getByText("Who is the first customer?")).toBeInTheDocument();
    expect(screen.getByText("Couriers, Shops, Cafes")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Edit answer: Who is the first customer?" }));
    expect(onEdit).toHaveBeenCalledOnce();
  });

  it("formats values that are not options", () => {
    render(<Harness answered start={{ selected: ["GB"], text: "" }} formatValue={(v) => (v === "GB" ? "United Kingdom" : v)} />);
    expect(screen.getByText("United Kingdom")).toBeInTheDocument();
  });
});

describe("QuestionCard passthrough and disabled", () => {
  it("puts caller data attributes on options, other input and edit button", () => {
    const { rerender } = render(
      <QuestionCard question="Q?" kind="single" options={OPTIONS} allowOther selected={[]} text="" onChange={() => undefined} optionProps={(v) => ({ "data-anchor": `x:${v}` })} otherProps={{ "data-anchor": "x:other" }} />,
    );
    expect(screen.getByRole("radio", { name: "Shops" })).toHaveAttribute("data-anchor", "x:o2");
    expect(screen.getByLabelText("Other")).toHaveAttribute("data-anchor", "x:other");
    rerender(<QuestionCard question="Q?" kind="single" options={OPTIONS} selected={["o1"]} text="" answered onEdit={() => undefined} editProps={{ "data-anchor": "x:edit" }} onChange={() => undefined} />);
    expect(screen.getByRole("button", { name: /Edit/ })).toHaveAttribute("data-anchor", "x:edit");
  });

  it("disables every control", () => {
    render(<Harness disabled allowOther />);
    for (const r of screen.getAllByRole("radio")) expect(r).toBeDisabled();
    expect(screen.getByLabelText("Other")).toBeDisabled();
  });

  it("renders extra content between options and Other", () => {
    render(<Harness allowOther extra={<button type="button">Pick a country</button>} />);
    expect(screen.getByRole("button", { name: "Pick a country" })).toBeInTheDocument();
  });
});

describe("QuestionCard slots", () => {
  it("renders eyebrow, intro and footer in open mode only", () => {
    const slots = { eyebrow: <span>Conflict</span>, intro: <ul><li>Fact one</li></ul>, footer: <button type="button">Save answer</button> };
    const { rerender } = render(<Harness {...slots} />);
    expect(screen.getByText("Conflict")).toBeInTheDocument();
    expect(screen.getByText("Fact one")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save answer" })).toBeInTheDocument();
    rerender(<Harness {...slots} answered start={{ selected: ["o2"], text: "" }} />);
    expect(screen.queryByText("Conflict")).toBeNull();
    expect(screen.queryByRole("button", { name: "Save answer" })).toBeNull();
  });
});
