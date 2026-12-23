import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearQueryCache, setQueryData } from "../../state/useQuery";
import { Markdown } from "./Markdown";

function Loc() {
  const l = useLocation();
  return <output data-testid="loc">{l.pathname + l.search}</output>;
}

function show(text: string, path = "/ideas/idea-1/desk") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/ideas/:ideaId/*" element={<><Markdown text={text} /><Loc /></>} />
        <Route path="*" element={<><Markdown text={text} /><Loc /></>} />
      </Routes>
    </MemoryRouter>,
  );
}

const md = (c: HTMLElement) => c.querySelector(".chat-md") as HTMLElement;

beforeEach(() => clearQueryCache());
afterEach(() => clearQueryCache());

describe("Markdown blocks", () => {
  it("renders paragraphs, line breaks and headings (never h1/h2)", () => {
    const { container } = show("# Title\n## Sub\n### Third\n\nfirst line\nsecond line\n\nnext para");
    const root = md(container);
    expect(root.querySelector("h1,h2,h3,h4,h5,h6")).toBeNull();
    expect([...root.querySelectorAll(".md-h")].map((e) => e.getAttribute("data-level"))).toEqual(["1", "2", "3"]);
    expect(root.querySelectorAll("p.md-p")).toHaveLength(2);
    expect(root.querySelector("br")).not.toBeNull();
  });

  it("renders nested lists up to three levels", () => {
    const { container } = show("- a\n  - b\n    - c\n      - d\n- e\n\n1. one\n2. two");
    const root = md(container);
    expect(root.querySelectorAll("ul")).toHaveLength(3 + 0);
    expect(root.querySelector("ul > li > ul > li > ul > li")?.textContent).toContain("c");
    expect(root.querySelector("ul ul ul ul")).toBeNull();
    expect(root.querySelectorAll("ol > li")).toHaveLength(2);
  });

  it("handles the real reply shape", () => {
    const { container } = show("**Intake:** x.\n- **Problem:**\n  - f-customer-0: job.\n  - second\n**Cited (2)**\n- last");
    const root = md(container);
    expect(root.querySelectorAll("ul")).toHaveLength(3);
    expect(root.querySelector("ul ul")?.children).toHaveLength(2);
    expect(root.querySelectorAll("strong").length).toBeGreaterThanOrEqual(3);
  });

  it("renders blockquotes, rules, code fences and tables", () => {
    const { container } = show("> quoted **b**\n\n---\n\n```ts\nconst a = 1;\n**not bold**\n```\n\n| A | B |\n|---|:-:|\n| 1 | 2 |\n| 3 |");
    const root = md(container);
    expect(root.querySelector("blockquote strong")?.textContent).toBe("b");
    expect(root.querySelector("hr")).not.toBeNull();
    expect(root.querySelector("pre code")?.textContent).toBe("const a = 1;\n**not bold**");
    expect(root.querySelector("pre strong")).toBeNull();
    expect(root.querySelectorAll("th")).toHaveLength(2);
    expect(root.querySelectorAll("tbody tr")).toHaveLength(2);
    expect(root.querySelector(".md-table-wrap table")).not.toBeNull();
  });
});

describe("Markdown inline", () => {
  it("renders bold, italics, code and safe links", () => {
    const { container } = show("**b** *i* _j_ `c` [ok](https://example.com/x) https://example.org/p.");
    const root = md(container);
    expect(root.querySelector("strong")?.textContent).toBe("b");
    expect([...root.querySelectorAll("em")].map((e) => e.textContent)).toEqual(["i", "j"]);
    expect(root.querySelector("code")?.textContent).toBe("c");
    const links = [...root.querySelectorAll("a.md-link")] as HTMLAnchorElement[];
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["https://example.com/x", "https://example.org/p"]);
    for (const a of links) {
      expect(a.target).toBe("_blank");
      expect(a.rel).toBe("noopener noreferrer");
    }
  });

  it("shows javascript: links as plain text", () => {
    const { container } = show("[click](javascript:alert(1)) and [d](data:text/html,x)");
    const root = md(container);
    expect(root.querySelector("a")).toBeNull();
    expect(root.textContent).toContain("click");
  });

  it("renders HTML as literal text", () => {
    const { container } = show('<img src=x onerror="alert(1)"> <script>bad()</script>');
    const root = md(container);
    expect(root.querySelector("img,script")).toBeNull();
    expect(root.textContent).toContain("<img src=x");
    expect(root.textContent).toContain("<script>bad()</script>");
  });

  it("keeps snake_case and lone markers literal", () => {
    const { container } = show("use snake_case_name and 2 * 3 = 6");
    expect(md(container).querySelector("em")).toBeNull();
    expect(md(container).textContent).toBe("use snake_case_name and 2 * 3 = 6");
  });
});

describe("Markdown streaming", () => {
  it.each(["**unclosed bold", "*unclosed", "`open code", "[half](https://exa", "[half", "| A | B |", "| A | B |\n|---", "```ts\nconst a", "- item\n  - ", "> ", "#", "1."])("tolerates %j", (partial) => {
    expect(() => show(partial)).not.toThrow();
  });

  it("keeps an unclosed ** literal, then bolds once it closes", () => {
    const { container, rerender } = show("hello **wor");
    expect(md(container).textContent).toBe("hello **wor");
    expect(md(container).querySelector("strong")).toBeNull();
    rerender(
      <MemoryRouter>
        <Markdown text="hello **wor**" />
      </MemoryRouter>,
    );
    expect(md(container).querySelector("strong")?.textContent).toBe("wor");
  });

  it("renders an open code fence as code", () => {
    const { container } = show("```\nline **x**");
    expect(md(container).querySelector("pre code")?.textContent).toBe("line **x**");
  });
});

describe("finding chips", () => {
  it("chips ids with persona name and a 1-based number, but not inside code", () => {
    setQueryData("personas", [{ id: "customer", name: "Customer Voice", initials: "CV" }]);
    const { container } = show("see f-customer-3 and `f-customer-3`\n\n```\nf-customer-3\n```");
    const root = md(container);
    const chips = root.querySelectorAll("a.md-chip");
    expect(chips).toHaveLength(1);
    expect(chips[0]?.textContent).toBe("Customer Voice · 4");
    expect(root.querySelectorAll("code")).toHaveLength(2);
    expect(root.querySelectorAll("code a")).toHaveLength(0);
  });

  it("falls back to the plain persona name and links to the report when it is not cached", async () => {
    show("f-intake-0");
    const chip = screen.getByRole("link", { name: "Intake · 1" });
    expect(chip.getAttribute("href")).toBe("/ideas/idea-1/report");
    await userEvent.click(chip);
    expect(screen.getByTestId("loc").textContent).toBe("/ideas/idea-1/report");
  });

  it("navigates to the finding's dimension tab and carries its text as title", async () => {
    setQueryData("report:idea-1:latest", {
      report: {
        findings: [
          { id: "f-customer-0", persona: "customer", dimension: "demand", text: "Zero finding.", grounding: { kind: "estimate", method: "m" } },
          { id: "f-customer-1", persona: "customer", dimension: "demand", text: "Pull from night-shift workers.", grounding: { kind: "estimate", method: "m" } },
        ],
        dimensions: [{ key: "demand", label: "Customer demand", score: 5, owner: "customer" }],
      },
    });
    show("f-customer-1");
    const chip = screen.getByRole("link", { name: "Customer · 2" });
    expect(chip.getAttribute("title")).toBe("Pull from night-shift workers.");
    await userEvent.click(chip);
    expect(screen.getByTestId("loc").textContent).toBe("/ideas/idea-1/report?tab=customer-demand");
  });
});
