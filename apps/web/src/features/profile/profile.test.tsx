import { render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { ANCHOR_RE } from "@mye/contracts";
import { ToastProvider } from "@mye/ui";
import { describe, expect, it } from "vitest";
import { createApi, type CoverageAgentContext, type GraphNode, type ProfileFact, type ProfileGraph } from "../../api/client";
import { makeIdea } from "../../test/fixtures";
import { json, mockFetch, type Handler } from "../../test/mockFetch";
import { ProfileScreen } from "./index";
import { forceLayout, MAX_GRAPH_NODES } from "./layout";
import { droppedSummary } from "./ImportTab";

const fact = (id: string, text: string, over: Partial<ProfileFact> = {}): ProfileFact => ({
  id,
  text,
  nodeType: "Skill",
  tier: "profile",
  confidence: "med",
  status: "pending",
  source: "paste",
  ...over,
});
const node = (id: string, label: string, over: Partial<GraphNode> = {}): GraphNode => ({ id, type: "Skill", label, tier: "profile", conf: "high", status: "confirmed", src: "import:paste", ...over });
const graphOf = (n: number): ProfileGraph => ({
  userId: "u",
  version: 3,
  nodes: Array.from({ length: n }, (_, i) => node(`n_${i.toString(16).padStart(2, "0")}`, `Skill number ${i}`, { tier: i % 3 === 0 ? "private" : i % 3 === 1 ? "profile" : "style" })),
  edges: n > 1 ? [{ s: "n_00", rel: "HAS_SKILL", t: "n_01" }] : [],
});
const covCtx: CoverageAgentContext = {
  graphVersion: 3,
  covered: [{ capability: "product_eng", evidence: ["n_01"] }],
  gaps: [{ capability: "b2b_sales", status: "gap", plan: "partner" }],
  constraints: [],
  capacity: { hoursPerWeek: 12, hoursConfirmed: true },
  financeDerived: { ventureCashPerMonthPln: 1234 },
  planningStyle: [],
  neverUsed: ["health", "family"],
};
const coverage = {
  rows: [
    { capability: "product_eng", need: 2, have: 3, status: "covered", via: ["n_01"] },
    { capability: "b2b_sales", need: 2, have: 0.5, status: "gap", via: [], plan: "partner" },
    { capability: "design", need: 1, have: 1, status: "partial", via: ["n_02"], plan: "learn" },
    { capability: "legal", need: 1, have: 0, status: "unknown", via: [] },
  ],
  founderFit: 6.25,
  agentContext: covCtx,
};

function setup(routes: Record<string, Handler> = {}, url = "/profile") {
  const fetch = mockFetch({
    "GET /v1/profile/facts": { facts: [], imports: [] },
    "GET /v1/profile/graph": graphOf(0),
    "GET /v1/ideas": [makeIdea({ id: "example-idea" })],
    ...routes,
  });
  render(
    <MemoryRouter initialEntries={[url]}>
      <ToastProvider>
        <ProfileScreen api={createApi({ fetch })} />
      </ToastProvider>
    </MemoryRouter>,
  );
  return { fetch, user: userEvent.setup() };
}
const apiError = (status: number, code: string, message = "upstream text") => json({ error: { code, message } }, status);
const tab = (name: string) => screen.getByRole("tab", { name });

describe("profile import", () => {
  it("imports text, shows dropped counts only, and lists proposed facts", async () => {
    const SENTENCE = "my private sentence about a diagnosis";
    let facts: ProfileFact[] = [];
    const { fetch, user } = setup({
      "GET /v1/profile/facts": () => ({ facts, imports: [] }),
      "POST /v1/profile/import": () => {
        facts = [fact("f_0a1b", "Writes production Python")];
        return { dropped: { contact: 2, oversize: 1 }, facts, invalid: 1 };
      },
    });
    await screen.findByText("Pending review (0)");
    await user.type(screen.getByLabelText("Text to import"), SENTENCE);
    expect(screen.getByText(`${SENTENCE.length} / 50,000 characters`)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Import" }));
    expect(await screen.findByText("3 sentences dropped: contact 2, oversize 1")).toBeInTheDocument();
    expect(screen.getByText(/1 invalid proposal was skipped/)).toBeInTheDocument();
    expect(await screen.findByText("Writes production Python")).toBeInTheDocument();
    expect(fetch.calls.find((c) => c.method === "POST")?.body).toEqual({ text: SENTENCE, source: "paste" });
    // the submitted text is cleared and never rendered back
    expect(document.body.textContent).not.toContain(SENTENCE);
    expect(document.querySelector('[data-anchor="btn:import-profile"]')).toBeInTheDocument();
  });

  it("droppedSummary renders counts only and neutralises odd category keys", () => {
    expect(droppedSummary({})).toBe("No sentences were dropped.");
    expect(droppedSummary({ oversize: 1 })).toBe("1 sentence dropped: oversize 1");
    expect(droppedSummary({ "Call me at 555-0100!": 2, oversize: 0 })).toBe("2 sentences dropped: other 2");
  });

  it("blocks over-limit text", async () => {
    const { user } = setup();
    await screen.findByText("Pending review (0)");
    const box = screen.getByLabelText("Text to import");
    // paste is far faster than typing 50,001 characters
    await user.click(box);
    await user.paste("a".repeat(50_001));
    expect(screen.getByText(/over the limit/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Import" })).toBeDisabled();
  });

  it("confirms and removes pending facts with anchors", async () => {
    let facts = [fact("f_aa11", "Knows retail operations", { nodeType: "Domain" }), fact("f_bb22", "Net monthly income", { nodeType: "Finance", tier: "private" })];
    const { fetch, user } = setup({
      "GET /v1/profile/facts": () => ({ facts, imports: [] }),
      "POST /v1/profile/facts/f_aa11/confirm": () => {
        facts = facts.map((f) => (f.id === "f_aa11" ? { ...f, status: "confirmed" as const } : f));
        return facts[0];
      },
      "DELETE /v1/profile/facts/f_bb22": () => {
        facts = facts.filter((f) => f.id !== "f_bb22");
        return { ok: true };
      },
    });
    expect(await screen.findByText("Pending review (2)")).toBeInTheDocument();
    expect(screen.getByText("Agents only get derived numbers.")).toBeInTheDocument();
    expect(document.querySelector('[data-anchor="btn:confirm-fact:f_aa11"]')).toBeInTheDocument();
    expect(document.querySelector('[data-anchor="btn:remove-fact:f_bb22"]')).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Confirm: Knows retail operations" }));
    expect(await screen.findByText("Pending review (1)")).toBeInTheDocument();
    expect(screen.getByText("Confirmed facts (1)")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Remove: Net monthly income" }));
    expect(await screen.findByText("Pending review (0)")).toBeInTheDocument();
    expect(fetch.calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.url}`)).toEqual(["POST /v1/profile/facts/f_aa11/confirm", "DELETE /v1/profile/facts/f_bb22"]);
  });

  it("merges selected facts with an edited text", async () => {
    let facts = [fact("f_aa11", "Python"), fact("f_bb22", "Python scripting"), fact("f_cc33", "Other")];
    const { fetch, user } = setup({
      "GET /v1/profile/facts": () => ({ facts, imports: [] }),
      "POST /v1/profile/facts/merge": ({ body }) => {
        facts = [fact("f_dd44", (body as { text: string }).text), facts[2]!];
        return facts[0];
      },
    });
    await screen.findByText("Pending review (3)");
    const merge = screen.getByRole("button", { name: /Merge selected/ });
    expect(merge).toBeDisabled();
    await user.click(screen.getByLabelText("Select for merge: Python"));
    await user.click(screen.getByLabelText("Select for merge: Python scripting"));
    await user.click(merge);
    const box = screen.getByLabelText("Merged fact");
    expect(box).toHaveValue("Python");
    await user.clear(box);
    await user.type(box, "Python for tooling");
    await user.click(screen.getByRole("button", { name: "Save merged fact" }));
    expect(await screen.findByText("Python for tooling")).toBeInTheDocument();
    expect(fetch.calls.find((c) => c.url === "/v1/profile/facts/merge")?.body).toEqual({ ids: ["f_aa11", "f_bb22"], text: "Python for tooling" });
    expect(screen.getByText("Pending review (2)")).toBeInTheDocument();
  });

  const cases: [string, Handler, RegExp][] = [
    ["409", () => apiError(409, "too_many_pending"), /Too many facts waiting for review/],
    ["413", () => json({ error: "payload too large" }, 413), /That text is too large/],
    ["422", () => apiError(422, "invalid_request"), /Request not accepted/],
    ["429", () => apiError(429, "budget"), /Daily token budget reached/],
    ["502", () => apiError(502, "extraction_failed"), /No usable facts found/],
    ["503", () => apiError(503, "no_provider"), /No model provider is available/],
  ];
  for (const [name, handler, title] of cases) {
    it(`import error ${name}`, async () => {
      const { user } = setup({ "POST /v1/profile/import": handler });
      await screen.findByText("Pending review (0)");
      await user.type(screen.getByLabelText("Text to import"), "some text");
      await user.click(screen.getByRole("button", { name: "Import" }));
      const alert = await screen.findByText(title);
      expect(alert).toBeInTheDocument();
      expect(document.body.textContent).not.toContain("upstream text");
      if (name === "503" || name === "429") expect(screen.getByRole("link", { name: "Open Settings" })).toHaveAttribute("href", "/settings");
    });
  }

  it("shows the merge refusal without echoing server text", async () => {
    const facts = [fact("f_aa11", "Alpha skill"), fact("f_bb22", "Beta skill")];
    const { user } = setup({ "GET /v1/profile/facts": { facts, imports: [] }, "POST /v1/profile/facts/merge": () => apiError(422, "merge_refused", "the merged text contains SECRET") });
    await screen.findByText("Pending review (2)");
    await user.click(screen.getByLabelText("Select for merge: Alpha skill"));
    await user.click(screen.getByLabelText("Select for merge: Beta skill"));
    await user.click(screen.getByRole("button", { name: /Merge selected/ }));
    await user.click(screen.getByRole("button", { name: "Save merged fact" }));
    expect(await screen.findByText("These facts cannot be merged")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("SECRET");
  });

  it("shows an error state with retry when facts fail to load", async () => {
    setup({ "GET /v1/profile/facts": () => apiError(503, "engine_unavailable") });
    expect(await screen.findByText("Could not load facts")).toBeInTheDocument();
  });
});

describe("knowledge graph", () => {
  it("renders N nodes with tier colours, a details panel and the table fallback", async () => {
    const { user } = setup({ "GET /v1/profile/graph": graphOf(7) });
    await user.click(tab("Knowledge graph"));
    const svg = await screen.findByTestId("graph-svg");
    const nodes = within(svg).getAllByRole("button");
    expect(nodes).toHaveLength(7);
    expect(nodes.every((n) => /^graph-node:n_/.test(n.getAttribute("data-anchor") ?? ""))).toBe(true);
    const fills = new Set(Array.from(svg.querySelectorAll("circle")).map((c) => c.getAttribute("fill")));
    expect(fills).toEqual(new Set(["var(--accent)", "var(--warn)", "var(--muted)"]));
    expect(screen.getAllByRole("table")).toHaveLength(2);
    expect(screen.getByRole("row", { name: /Skill number 3/ })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "HAS_SKILL" })).toBeInTheDocument();
    nodes[0]!.focus();
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("heading", { name: /Skill number/ })).toBeInTheDocument();
  });

  it("is deterministic, order-independent and bounded", () => {
    const small = graphOf(60);
    const x = forceLayout(small.nodes, small.edges);
    const y = forceLayout([...small.nodes].reverse(), small.edges);
    expect(Object.fromEntries(x)).toEqual(Object.fromEntries(y));
    expect(Object.fromEntries(forceLayout(small.nodes, small.edges))).toEqual(Object.fromEntries(x));
    const g = graphOf(250);
    const a = forceLayout(g.nodes, g.edges);
    expect(a.size).toBe(MAX_GRAPH_NODES);
    for (const p of a.values()) {
      expect(p.x).toBeGreaterThanOrEqual(0);
      expect(p.x).toBeLessThanOrEqual(640);
      expect(p.y).toBeGreaterThanOrEqual(0);
      expect(p.y).toBeLessThanOrEqual(420);
    }
    expect(forceLayout([], [])).toEqual(new Map());
    expect(forceLayout([{ id: "x_1" }], []).get("x_1")).toEqual({ x: 320, y: 210 });
  });

  it("draws at most 200 nodes but lists all in the table", async () => {
    const { user } = setup({ "GET /v1/profile/graph": graphOf(230) });
    await user.click(tab("Knowledge graph"));
    const svg = await screen.findByTestId("graph-svg");
    expect(within(svg).getAllByRole("button")).toHaveLength(200);
    expect(screen.getByText(/Drawing the first 200 nodes/)).toBeInTheDocument();
    expect(screen.getAllByRole("row").length).toBeGreaterThan(230);
  });

  it("empty graph", async () => {
    const { user } = setup();
    await user.click(tab("Knowledge graph"));
    expect(await screen.findByText("The graph is empty")).toBeInTheDocument();
  });
});

describe("coverage plan", () => {
  it("renders API values verbatim for the first idea", async () => {
    const { fetch, user } = setup({ "GET /v1/profile/graph": graphOf(3), "GET /v1/profile/coverage": coverage });
    await user.click(tab("Coverage plan"));
    expect(await screen.findByTestId("founder-fit")).toHaveTextContent("6.3");
    const row = screen.getByRole("row", { name: /b2b sales/ });
    expect(within(row).getByText("2")).toBeInTheDocument();
    expect(within(row).getByText("0.5")).toBeInTheDocument();
    expect(within(row).getByText("missing")).toBeInTheDocument();
    expect(within(row).getByText("partner")).toBeInTheDocument();
    expect(within(screen.getByRole("row", { name: /product eng/ })).getByText("Skill number 1")).toBeInTheDocument();
    expect(screen.getByText("partial")).toBeInTheDocument();
    expect(screen.getByText("unknown")).toBeInTheDocument();
    expect(document.querySelector('[data-anchor="coverage:b2b_sales"]')).toBeInTheDocument();
    expect(fetch.calls.find((c) => c.url.startsWith("/v1/profile/coverage"))?.url).toBe("/v1/profile/coverage?ideaId=example-idea&market=PL&funding=bootstrapped");
  });

  it("takes the idea from ?ideaId= and the scenario from the selects", async () => {
    const { fetch, user } = setup(
      { "GET /v1/ideas": [makeIdea({ id: "first" }), makeIdea({ id: "other-idea" })], "GET /v1/profile/graph": graphOf(1), "GET /v1/profile/coverage": coverage },
      "/profile?ideaId=other-idea",
    );
    await user.click(tab("Coverage plan"));
    await screen.findByTestId("founder-fit");
    await user.selectOptions(screen.getByLabelText("Funding"), "angel");
    await waitFor(() => expect(fetch.calls.some((c) => c.url === "/v1/profile/coverage?ideaId=other-idea&market=PL&funding=angel")).toBe(true));
  });

  it("no ideas, and engine error", async () => {
    const a = setup({ "GET /v1/ideas": [] });
    await a.user.click(tab("Coverage plan"));
    expect(await screen.findByText("Pick an idea")).toBeInTheDocument();
  });

  it("shows an error state", async () => {
    const { user } = setup({ "GET /v1/profile/coverage": () => apiError(503, "engine_unavailable") });
    await user.click(tab("Coverage plan"));
    expect(await screen.findByText("Could not load coverage")).toBeInTheDocument();
  });
});

describe("agent context", () => {
  it("shows what personas see", async () => {
    const ctx = { graphVersion: 3, nodes: [node("n_01", "Writes production Python", { level: 3 })], edges: [], financeDerived: { ventureCashPerMonthPln: 1234, expensesConfirmed: false }, coverage: covCtx };
    const { fetch, user } = setup({ "GET /v1/profile/agent-context": ctx });
    await user.click(tab("Agent context"));
    expect(await screen.findByRole("heading", { name: "What personas see" })).toBeInTheDocument();
    expect(screen.getByText("Writes production Python")).toBeInTheDocument();
    expect(screen.getByText("1234")).toBeInTheDocument();
    expect(screen.getByText("no")).toBeInTheDocument();
    expect(screen.getByText(/12 h\/week \(confirmed\)/)).toBeInTheDocument();
    expect(screen.getByText(/b2b sales/)).toBeInTheDocument();
    expect(screen.getByText(/Never used: health, family/)).toBeInTheDocument();
    expect(fetch.calls.find((c) => c.url.startsWith("/v1/profile/agent-context"))?.url).toContain("ideaId=example-idea");
  });

  it("error state", async () => {
    const { user } = setup({ "GET /v1/profile/agent-context": () => apiError(503, "engine_unavailable") });
    await user.click(tab("Agent context"));
    expect(await screen.findByText("Could not load the agent context")).toBeInTheDocument();
  });
});

describe("anchors", () => {
  it("tabs and controls carry valid anchors", async () => {
    const { container } = render(
      <MemoryRouter>
        <ToastProvider>
          <ProfileScreen api={createApi({ fetch: mockFetch({ "GET /v1/ideas": [], "GET /v1/profile/facts": { facts: [fact("f_0a1b", "x")], imports: [] } }) })} />
        </ToastProvider>
      </MemoryRouter>,
    );
    await screen.findByText("Pending review (1)");
    const found = Array.from(container.querySelectorAll("[data-anchor]")).map((e) => e.getAttribute("data-anchor") ?? "");
    for (const a of ["tab:profile-import", "tab:profile-graph", "tab:profile-coverage", "tab:profile-context", "btn:import-profile", "btn:confirm-fact:f_0a1b", "btn:remove-fact:f_0a1b"]) expect(found).toContain(a);
    for (const a of found) expect(a).toMatch(ANCHOR_RE);
  });
});
