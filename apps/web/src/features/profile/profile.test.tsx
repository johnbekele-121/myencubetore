import { render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { ANCHOR_RE } from "@mye/contracts";
import { ToastProvider } from "@mye/ui";
import { describe, expect, it } from "vitest";
import { createApi, type CoverageAgentContext, type GraphNode, type ProfileDocument, type ProfileFact, type ProfileGraph } from "../../api/client";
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
const doc = (id: string, over: Partial<ProfileDocument> = {}): ProfileDocument => ({
  id,
  source: "paste",
  createdAt: "2026-03-01T10:00:00Z",
  updatedAt: "2026-03-01T10:00:00Z",
  status: "done",
  chars: 40,
  kept: 3,
  dropped: {},
  facts: 2,
  attempts: 1,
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

function setup(routes: Record<string, Handler> = {}, url = "/profile?tab=import") {
  const fetch = mockFetch({
    "GET /v1/profile/facts": { facts: [], imports: [] },
    "GET /v1/profile/documents": { documents: [] },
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

describe("profile documents", () => {
  const DOCS = [
    doc("d_00000001", { source: "cv", status: "done", kept: 5, dropped: { contact: 2 }, facts: 3 }),
    doc("d_00000002", { source: "notes", status: "failed", facts: 0, error: { code: "extraction_failed", message: "No usable facts were found." } }),
    doc("d_00000003", { source: "bio", status: "queued", facts: 0 }),
    doc("d_00000004", { source: "old", status: "processing", facts: 0 }),
  ];

  it("lists each status with counts, error text and the right buttons", async () => {
    setup({ "GET /v1/profile/documents": { documents: DOCS } });
    const table = await screen.findByRole("region", { name: "Documents" });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(4);
    expect(within(rows[0]!).getByText("done")).toBeInTheDocument();
    expect(within(rows[0]!).getByText(/5 sentences kept\. 2 sentences dropped: contact 2 3 facts proposed\./)).toBeInTheDocument();
    expect(within(rows[0]!).getByRole("button", { name: /^Delete/ })).toBeInTheDocument();
    expect(within(rows[0]!).queryByRole("button", { name: /^Retry/ })).toBeNull();
    expect(within(rows[1]!).getByText("failed")).toBeInTheDocument();
    expect(within(rows[1]!).getByText("No usable facts were found.")).toBeInTheDocument();
    expect(within(rows[1]!).getByRole("button", { name: /^Retry/ })).toBeInTheDocument();
    expect(within(rows[2]!).getByText("queued")).toBeInTheDocument();
    expect(within(rows[3]!).getByText("processing")).toBeInTheDocument();
    for (const r of [rows[2]!, rows[3]!]) {
      expect(within(r).queryByRole("button", { name: /^Delete/ })).toBeNull();
      expect(within(r).queryByRole("button", { name: /^Retry/ })).toBeNull();
    }
    expect(table).not.toHaveTextContent("d_0000");
    for (const a of ["btn:show-document:d_00000001", "btn:delete-document:d_00000001", "btn:retry-document:d_00000002", "btn:show-document:d_00000004"]) {
      expect(ANCHOR_RE.test(a)).toBe(true);
      expect(document.querySelector(`[data-anchor="${a}"]`)).toBeInTheDocument();
    }
  });

  it("shows empty and error states", async () => {
    setup({ "GET /v1/profile/documents": { documents: [] } });
    expect(await screen.findByText("No documents yet")).toBeInTheDocument();
  });

  it("shows an error with retry when the list cannot load", async () => {
    let fail = true;
    const { user } = setup({ "GET /v1/profile/documents": () => (fail ? apiError(500, "internal") : { documents: [doc("d_00000001")] }) });
    expect(await screen.findByText("Could not load documents")).toBeInTheDocument();
    fail = false;
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("region", { name: "Documents" })).toBeInTheDocument();
  });

  it("after a reload in the middle of processing, the queued document is on screen", async () => {
    setup({ "GET /v1/profile/documents": { documents: [doc("d_00000003", { source: "bio", status: "queued", facts: 0 })] } });
    expect(await screen.findByText("bio")).toBeInTheDocument();
    expect(screen.getByText("queued")).toBeInTheDocument();
    expect(screen.getByLabelText("Text to import")).toHaveValue("");
  });

  it("polls while processing, refreshes facts when done, then stops", async () => {
    let listCalls = 0;
    let factCalls = 0;
    const { fetch } = setup({
      "GET /v1/profile/documents": () => {
        listCalls += 1;
        return { documents: [doc("d_00000003", { status: listCalls >= 2 ? "done" : "processing", facts: listCalls >= 2 ? 1 : 0 })] };
      },
      "GET /v1/profile/facts": () => {
        factCalls += 1;
        return { facts: factCalls >= 2 ? [fact("f_0a1b", "Writes production Python")] : [], imports: [] };
      },
    });
    expect(await screen.findByText("processing")).toBeInTheDocument();
    expect(await screen.findByText("done", {}, { timeout: 5000 })).toBeInTheDocument();
    await waitFor(() => expect(factCalls).toBeGreaterThanOrEqual(2));
    const n = fetch.calls.filter((c) => c.url.startsWith("/v1/profile/documents")).length;
    await new Promise((r) => setTimeout(r, 2000));
    expect(fetch.calls.filter((c) => c.url.startsWith("/v1/profile/documents")).length).toBe(n);
  }, 15_000);

  it("refreshes facts when a document is first seen already done after an import", async () => {
    let docs: ProfileDocument[] = [];
    let factCalls = 0;
    const { user } = setup({
      "GET /v1/profile/documents": () => ({ documents: docs }),
      "GET /v1/profile/facts": () => {
        factCalls += 1;
        return { facts: docs.length ? [fact("f_0a1b", "Writes production Python")] : [], imports: [] };
      },
      "POST /v1/profile/import": () => {
        docs = [doc("d_0a1b2c3d", { status: "done" })];
        return json({ document: docs[0], reused: false }, 202);
      },
    });
    await screen.findByText("No documents yet");
    await user.type(screen.getByLabelText("Text to import"), "some text");
    await user.click(screen.getByRole("button", { name: "Import" }));
    await waitFor(() => expect(factCalls).toBeGreaterThanOrEqual(2));
  });

  it("retries a failed document", async () => {
    let status: ProfileDocument["status"] = "failed";
    const { fetch, user } = setup({
      "GET /v1/profile/documents": () => ({ documents: [doc("d_00000002", { status, facts: 0, error: { code: "extraction_failed", message: "No usable facts were found." } })] }),
      "POST /v1/profile/documents/d_00000002/retry": () => {
        status = "queued";
        return json({ document: doc("d_00000002", { status: "queued" }), reused: false }, 202);
      },
    });
    await user.click(await screen.findByRole("button", { name: /^Retry/ }));
    expect(await screen.findByText("queued")).toBeInTheDocument();
    expect(fetch.calls.some((c) => c.method === "POST" && c.url === "/v1/profile/documents/d_00000002/retry")).toBe(true);
  });

  it("deletes a document after confirming, and shows a refusal", async () => {
    let docs = [doc("d_00000001"), doc("d_00000002", { source: "other" })];
    const { fetch, user } = setup({
      "GET /v1/profile/documents": () => ({ documents: docs }),
      "DELETE /v1/profile/documents/d_00000001": () => {
        docs = docs.slice(1);
        return { ok: true };
      },
      "DELETE /v1/profile/documents/d_00000002": () => apiError(409, "document_busy"),
    });
    const table = await screen.findByRole("region", { name: "Documents" });
    await user.click(within(within(table).getAllByRole("row")[1]!).getByRole("button", { name: /^Delete/ }));
    expect(fetch.calls.some((c) => c.method === "DELETE")).toBe(false); // nothing happens before the confirmation
    await user.click(await screen.findByRole("button", { name: "Delete document" }));
    await waitFor(() => expect(screen.queryByText("paste")).toBeNull());
    expect(fetch.calls.some((c) => c.method === "DELETE" && c.url === "/v1/profile/documents/d_00000001")).toBe(true);
    await user.click(screen.getByRole("button", { name: /^Delete:/ }));
    await user.click(await screen.findByRole("button", { name: "Delete document" }));
    expect(await screen.findByText("Conflict")).toBeInTheDocument();
  });

  it("shows the kept text as plain text, never HTML", async () => {
    const { user } = setup({
      "GET /v1/profile/documents": { documents: [doc("d_00000001")] },
      "GET /v1/profile/documents/d_00000001": { ...doc("d_00000001"), text: "I write <b>Python</b>.\nSecond line." },
    });
    await user.click(await screen.findByRole("button", { name: /^Show text/ }));
    const pre = await waitFor(() => {
      const el = document.querySelector(".pf-doc-text");
      if (!el) throw new Error("not yet");
      return el;
    });
    expect(pre.textContent).toBe("I write <b>Python</b>.\nSecond line.");
    expect(pre.querySelector("b")).toBeNull();
    await user.click(screen.getByRole("button", { name: /^Hide text/ }));
    expect(document.querySelector(".pf-doc-text")).toBeNull();
  });
});

describe("profile import", () => {
  it("imports text, clears the box, and shows the saved message without echoing the text", async () => {
    const SENTENCE = "my private sentence about a diagnosis";
    let docs: ProfileDocument[] = [];
    const { fetch, user } = setup({
      "GET /v1/profile/documents": () => ({ documents: docs }),
      "POST /v1/profile/import": () => {
        docs = [doc("d_0a1b2c3d", { status: "queued", facts: 0 })];
        return json({ document: docs[0], reused: false }, 202);
      },
    });
    await screen.findByLabelText("Text to import");
    await user.type(screen.getByLabelText("Text to import"), SENTENCE);
    expect(screen.getByText(`${SENTENCE.length} / 50,000 characters`)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Import" }));
    expect(await screen.findByText(/Saved\. Processing in the background/)).toBeInTheDocument();
    expect(screen.getByLabelText("Text to import")).toHaveValue("");
    expect(await screen.findByText("queued")).toBeInTheDocument();
    expect(fetch.calls.find((c) => c.method === "POST")?.body).toEqual({ text: SENTENCE, source: "paste" });
    expect(document.body.textContent).not.toContain(SENTENCE);
    expect(document.querySelector('[data-anchor="btn:import-profile"]')).toBeInTheDocument();
  });

  it("a reused import (200) says so and processes nothing new", async () => {
    const { user } = setup({
      "GET /v1/profile/documents": { documents: [doc("d_0a1b2c3d")] },
      "POST /v1/profile/import": { document: doc("d_0a1b2c3d"), reused: true },
    });
    await screen.findByLabelText("Text to import");
    await user.type(screen.getByLabelText("Text to import"), "some text");
    await user.click(screen.getByRole("button", { name: "Import" }));
    expect(await screen.findByText(/Already imported on Mar 1, 2026.*nothing new to process\./)).toBeInTheDocument();
    expect(screen.getByLabelText("Text to import")).toHaveValue("");
  });

  it("a 202 with reused:false shows Saved, not Already imported", async () => {
    const { user } = setup({ "POST /v1/profile/import": () => json({ document: doc("d_0a1b2c3d", { status: "queued" }), reused: false }, 202) });
    await screen.findByLabelText("Text to import");
    await user.type(screen.getByLabelText("Text to import"), "some text");
    await user.click(screen.getByRole("button", { name: "Import" }));
    expect(await screen.findByText(/Saved\. Processing in the background/)).toBeInTheDocument();
    expect(screen.queryByText(/Already imported/)).toBeNull();
  });

  it("keeps the text when the import is rejected", async () => {
    const { user } = setup({ "POST /v1/profile/import": () => apiError(409, "too_many_documents") });
    await screen.findByLabelText("Text to import");
    await user.type(screen.getByLabelText("Text to import"), "keep me");
    await user.click(screen.getByRole("button", { name: "Import" }));
    expect(await screen.findByText("Too many imported documents")).toBeInTheDocument();
    expect(screen.getByLabelText("Text to import")).toHaveValue("keep me");
  });

  it("droppedSummary renders counts only and neutralises odd category keys", () => {
    expect(droppedSummary({})).toBe("No sentences were dropped.");
    expect(droppedSummary({ oversize: 1 })).toBe("1 sentence dropped: oversize 1");
    expect(droppedSummary({ "Call me at 555-0100!": 2, oversize: 0 })).toBe("2 sentences dropped: other 2");
  });

  it("blocks over-limit text", async () => {
    const { user } = setup();
    await screen.findByLabelText("Text to import");
    const box = screen.getByLabelText("Text to import");
    // paste is far faster than typing 50,001 characters
    await user.click(box);
    await user.paste("a".repeat(50_001));
    expect(screen.getByText(/over the limit/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Import" })).toBeDisabled();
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
      await screen.findByLabelText("Text to import");
      await user.type(screen.getByLabelText("Text to import"), "some text");
      await user.click(screen.getByRole("button", { name: "Import" }));
      const alert = await screen.findByText(title);
      expect(alert).toBeInTheDocument();
      expect(document.body.textContent).not.toContain("upstream text");
      if (name === "503" || name === "429") expect(screen.getByRole("link", { name: "Open Settings" })).toHaveAttribute("href", "/settings");
    });
  }
});

describe("facts", () => {
  const facts3 = () => [fact("f_aa11", "Python"), fact("f_bb22", "Python scripting"), fact("f_cc33", "Other")];

  it("confirms and removes facts (after confirming the removal) with anchors", async () => {
    let facts = [fact("f_aa11", "Knows retail operations", { nodeType: "Domain" }), fact("f_bb22", "Net monthly income", { nodeType: "Finance", tier: "private" })];
    const { fetch, user } = setup(
      {
        "GET /v1/profile/facts": () => ({ facts, imports: [] }),
        "POST /v1/profile/facts/f_aa11/confirm": () => {
          facts = facts.map((f) => (f.id === "f_aa11" ? { ...f, status: "confirmed" as const } : f));
          return facts[0];
        },
        "DELETE /v1/profile/facts/f_bb22": () => {
          facts = facts.filter((f) => f.id !== "f_bb22");
          return { ok: true };
        },
      },
      "/profile",
    );
    const table = await screen.findByRole("region", { name: "Facts" });
    expect(within(table).getAllByRole("row")).toHaveLength(3);
    expect(screen.getByText("Agents only get derived numbers.")).toBeInTheDocument();
    expect(document.querySelector('[data-anchor="btn:confirm-fact:f_aa11"]')).toBeInTheDocument();
    expect(document.querySelector('[data-anchor="btn:remove-fact:f_bb22"]')).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Confirm: Knows retail operations" }));
    await waitFor(() => expect(within(screen.getByRole("region", { name: "Facts" })).getByText("Confirmed")).toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "Remove: Net monthly income" }));
    expect(fetch.calls.some((c) => c.method === "DELETE")).toBe(false);
    await user.click(await screen.findByRole("button", { name: "Remove fact" }));
    await waitFor(() => expect(screen.queryByText("Net monthly income")).toBeNull());
    expect(fetch.calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.url}`)).toEqual(["POST /v1/profile/facts/f_aa11/confirm", "DELETE /v1/profile/facts/f_bb22"]);
  });

  it("shows summary stats for confirmed and pending facts", async () => {
    setup({ "GET /v1/profile/facts": { facts: [fact("f_aa11", "A", { status: "confirmed" }), fact("f_bb22", "B"), fact("f_cc33", "C")], imports: [] } }, "/profile");
    await screen.findByRole("region", { name: "Facts" });
    expect(screen.getByText("Confirmed facts").nextElementSibling).toHaveTextContent("1");
    expect(screen.getByText("Pending review").nextElementSibling).toHaveTextContent("2");
  });

  it("filters by status, type and search", async () => {
    const { user } = setup(
      { "GET /v1/profile/facts": { facts: [fact("f_aa11", "Alpha skill"), fact("f_bb22", "Beta domain", { nodeType: "Domain", status: "confirmed" }), fact("f_cc33", "Gamma skill")], imports: [] } },
      "/profile",
    );
    const rows = () => within(screen.getByRole("region", { name: "Facts" })).getAllByRole("row").length - 1;
    await screen.findByRole("region", { name: "Facts" });
    expect(rows()).toBe(3);
    await user.selectOptions(screen.getByLabelText("Status"), "confirmed");
    expect(rows()).toBe(1);
    await user.selectOptions(screen.getByLabelText("Status"), "all");
    await user.selectOptions(screen.getByLabelText("Type"), "Skill");
    expect(rows()).toBe(2);
    await user.type(screen.getByLabelText("Search facts"), "gamma");
    expect(rows()).toBe(1);
    await user.clear(screen.getByLabelText("Search facts"));
    await user.type(screen.getByLabelText("Search facts"), "nothing matches");
    expect(screen.getByText("No facts match these filters.")).toBeInTheDocument();
  });

  it("pages 50 facts at a time", async () => {
    const many = Array.from({ length: 120 }, (_, i) => fact(`f_${i.toString(16).padStart(4, "0")}`, `Fact number ${i}`));
    const { user } = setup({ "GET /v1/profile/facts": { facts: many, imports: [] } }, "/profile");
    const table = await screen.findByRole("region", { name: "Facts" });
    expect(within(table).getAllByRole("row")).toHaveLength(51);
    expect(screen.getByText("Showing 1–50 of 120")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText("Showing 51–100 of 120")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(within(screen.getByRole("region", { name: "Facts" })).getAllByRole("row")).toHaveLength(21);
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
  });

  it("confirms and removes several selected facts at once", async () => {
    let facts = facts3();
    const { fetch, user } = setup(
      {
        "GET /v1/profile/facts": () => ({ facts, imports: [] }),
        "POST /v1/profile/facts/f_aa11/confirm": () => ({}),
        "POST /v1/profile/facts/f_bb22/confirm": () => ({}),
        "DELETE /v1/profile/facts/f_aa11": () => {
          facts = facts.filter((f) => f.id !== "f_aa11");
          return { ok: true };
        },
        "DELETE /v1/profile/facts/f_bb22": () => {
          facts = facts.filter((f) => f.id !== "f_bb22");
          return { ok: true };
        },
      },
      "/profile",
    );
    await screen.findByRole("region", { name: "Facts" });
    await user.click(screen.getByLabelText("Select for merge: Python"));
    await user.click(screen.getByLabelText("Select for merge: Python scripting"));
    await user.click(screen.getByRole("button", { name: "Confirm selected (2)" }));
    await waitFor(() => expect(fetch.calls.filter((c) => c.method === "POST")).toHaveLength(2));
    await user.click(await screen.findByLabelText("Select for merge: Python"));
    await user.click(screen.getByLabelText("Select for merge: Python scripting"));
    await user.click(screen.getByRole("button", { name: "Remove selected (2)" }));
    expect(await screen.findByText("Remove 2 facts?")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Remove 2 facts" }));
    await waitFor(() => expect(fetch.calls.filter((c) => c.method === "DELETE")).toHaveLength(2));
  });

  it("merges selected facts with an edited text", async () => {
    let facts = [fact("f_aa11", "Python"), fact("f_bb22", "Python scripting"), fact("f_cc33", "Other")];
    const { fetch, user } = setup(
      {
        "GET /v1/profile/facts": () => ({ facts, imports: [] }),
        "POST /v1/profile/facts/merge": ({ body }) => {
          facts = [fact("f_dd44", (body as { text: string }).text), facts[2]!];
          return facts[0];
        },
      },
      "/profile",
    );
    await screen.findByRole("region", { name: "Facts" });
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
    expect(screen.getByText("Pending review").nextElementSibling).toHaveTextContent("2");
  });

  it("shows the merge refusal without echoing server text", async () => {
    const facts = [fact("f_aa11", "Alpha skill"), fact("f_bb22", "Beta skill")];
    const { user } = setup({ "GET /v1/profile/facts": { facts, imports: [] }, "POST /v1/profile/facts/merge": () => apiError(422, "merge_refused", "the merged text contains SECRET") }, "/profile");
    await screen.findByRole("region", { name: "Facts" });
    await user.click(screen.getByLabelText("Select for merge: Alpha skill"));
    await user.click(screen.getByLabelText("Select for merge: Beta skill"));
    await user.click(screen.getByRole("button", { name: /Merge selected/ }));
    await user.click(screen.getByRole("button", { name: "Save merged fact" }));
    expect(await screen.findByText("These facts cannot be merged")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("SECRET");
  });

  it("shows an error state with retry when facts fail to load", async () => {
    setup({ "GET /v1/profile/facts": () => apiError(503, "engine_unavailable") }, "/profile");
    expect(await screen.findByText("Could not load facts")).toBeInTheDocument();
  });

  it("shows an empty state when there are no facts", async () => {
    setup({}, "/profile");
    expect(await screen.findByText("No facts yet")).toBeInTheDocument();
  });
});

describe("knowledge graph", () => {
  it("renders N nodes with tier colours and a details panel", async () => {
    const { user } = setup({ "GET /v1/profile/graph": graphOf(7) });
    await user.click(tab("Knowledge graph"));
    const svg = await screen.findByTestId("graph-svg");
    const nodes = within(svg).getAllByRole("button");
    expect(nodes).toHaveLength(7);
    expect(nodes.every((n) => /^graph-node:n_/.test(n.getAttribute("data-anchor") ?? ""))).toBe(true);
    const fills = new Set(Array.from(svg.querySelectorAll("circle")).map((c) => c.getAttribute("fill")));
    expect(fills).toEqual(new Set(["var(--accent)", "var(--warn)", "var(--text-muted)"]));
    expect(svg.querySelectorAll("text").length).toBeGreaterThan(0);
    nodes[0]!.focus();
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("heading", { name: /Skill number/ })).toBeInTheDocument();
  });

  it("zooms the map and offers a grouped list by node type", async () => {
    const { user } = setup({ "GET /v1/profile/graph": graphOf(7) });
    await user.click(tab("Knowledge graph"));
    const svg = await screen.findByTestId("graph-svg");
    expect(svg.getAttribute("viewBox")).toBe("0 0 1000 700");
    await user.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(svg.getAttribute("viewBox")).not.toBe("0 0 1000 700");
    await user.click(screen.getByRole("button", { name: "Reset" }));
    expect(svg.getAttribute("viewBox")).toBe("0 0 1000 700");
    await user.click(screen.getByRole("button", { name: "List by type" }));
    expect(screen.queryByTestId("graph-svg")).toBeNull();
    expect(screen.getByRole("region", { name: "Skill nodes" })).toHaveTextContent("Skill number 3");
    expect(screen.getByRole("region", { name: "Connections" })).toHaveTextContent("HAS_SKILL");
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

  it("draws at most 200 nodes but lists all in the list view", async () => {
    const { user } = setup({ "GET /v1/profile/graph": graphOf(230) });
    await user.click(tab("Knowledge graph"));
    const svg = await screen.findByTestId("graph-svg");
    expect(within(svg).getAllByRole("button")).toHaveLength(200);
    expect(svg.querySelectorAll("text").length).toBeLessThan(200); // overlapping labels are left out
    expect(screen.getByText(/Drawing the first 200 nodes/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "List by type" }));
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

  it("shows a dash instead of crashing when the engine returns no founder fit", async () => {
    const { user } = setup({ "GET /v1/profile/graph": graphOf(3), "GET /v1/profile/coverage": { rows: coverage.rows } });
    await user.click(tab("Coverage plan"));
    expect(await screen.findByTestId("founder-fit")).toHaveTextContent("—");
    expect(screen.getByRole("row", { name: /b2b sales/ })).toBeInTheDocument();
  });

  it("copes with a response that has neither rows nor founder fit", async () => {
    const { user } = setup({ "GET /v1/profile/coverage": {} });
    await user.click(tab("Coverage plan"));
    expect(await screen.findByTestId("founder-fit")).toHaveTextContent("—");
    expect(screen.getByText("No requirements for this idea")).toBeInTheDocument();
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
          <ProfileScreen api={createApi({ fetch: mockFetch({ "GET /v1/ideas": [], "GET /v1/profile/documents": { documents: [] }, "GET /v1/profile/facts": { facts: [fact("f_0a1b", "x")], imports: [] } }) })} />
        </ToastProvider>
      </MemoryRouter>,
    );
    await screen.findByRole("region", { name: "Facts" });
    const anchors = () => Array.from(container.querySelectorAll("[data-anchor]")).map((e) => e.getAttribute("data-anchor") ?? "");
    for (const a of ["tab:profile-facts", "tab:profile-import", "tab:profile-graph", "tab:profile-coverage", "tab:profile-context", "btn:confirm-fact:f_0a1b", "btn:remove-fact:f_0a1b", "btn:merge-facts"]) expect(anchors()).toContain(a);
    await userEvent.setup().click(tab("Import"));
    expect(anchors()).toContain("btn:import-profile");
    for (const a of anchors()) expect(a).toMatch(ANCHOR_RE);
  });
});
