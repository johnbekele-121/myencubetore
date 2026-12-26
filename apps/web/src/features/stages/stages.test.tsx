import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Link, MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ANCHOR_RE, type BuildPlan, type PrototypeSpec, type StageState } from "@mye/contracts";

const fetchRef: { current: typeof fetch } = { current: (() => Promise.reject(new Error("unset"))) as unknown as typeof fetch };
vi.mock("../../api/client", async (orig) => {
  const m = await orig<typeof import("../../api/client")>();
  return { ...m, api: m.createApi({ fetch: (...a: Parameters<typeof fetch>) => fetchRef.current(...a) }) };
});

import { json, mockFetch } from "../../test/mockFetch";
import { FIXTURE_IDEA_ID } from "../../test/fixtures";
import { anchorWrites } from "../../anchors";
import { clearQueryCache } from "../../state/useQuery";
import Prototype from "./Prototype";
import Plan from "./Plan";
import Launch, { REVOKE_AFTER_MS } from "./Launch";

const base = `/v1/ideas/${FIXTURE_IDEA_ID}`;

const state = (over: Partial<StageState> & { stage?: StageState["stage"] } = {}, gate: Partial<StageState["gate"]> = {}): StageState => ({
  ideaId: FIXTURE_IDEA_ID,
  stage: "prototype",
  gate: { overall: 72, threshold: 65, passed: true, reasons: [], ...gate },
  ...over,
});

const spec = (over: Partial<PrototypeSpec> = {}): PrototypeSpec => ({
  ideaId: FIXTURE_IDEA_ID,
  version: 2,
  summary: "Example summary <b>not html</b>",
  features: [
    { id: "f1", title: "Example feature", description: "Example description", priority: "must" },
    { id: "f2", title: "Second feature", description: "More", priority: "could" },
  ],
  screens: [{ id: "s1", name: "Example screen", purpose: "Example purpose", elements: ["Button A", "List B"] }],
  ...over,
});

const plan = (over: Partial<BuildPlan> = {}): BuildPlan => ({
  ideaId: FIXTURE_IDEA_ID,
  version: 1,
  phases: [{ id: "p1", name: "Example phase", goal: "Example goal", weeks: 4, deliverables: ["Deliverable one"] }],
  stack: [{ layer: "Web", choice: "Example choice", why: "Example why" }],
  staffing: [{ role: "Engineer", count: 2, source: "hire" }],
  finance: { runwayMonths: 14.50, "monthly.burn": "1200.00", nested: { a: 1 } },
  ...over,
});

const err = (status: number, error: string, extra: object = {}) => json({ error, ...extra }, status);

function setup(path: string, routes: Record<string, object | ((r: { body: unknown }) => unknown)>) {
  const f = mockFetch(routes as never);
  fetchRef.current = f;
  render(
    <MemoryRouter initialEntries={[`/ideas/${FIXTURE_IDEA_ID}/${path}`]}>
      <Routes>
        <Route path="ideas/:ideaId/prototype" element={<Prototype />} />
        <Route path="ideas/:ideaId/plan" element={<Plan />} />
        <Route path="ideas/:ideaId/launch" element={<Launch />} />
        <Route path="settings" element={<p>settings page</p>} />
      </Routes>
    </MemoryRouter>,
  );
  return f;
}

beforeEach(() => clearQueryCache());

describe("stage bar", () => {
  it("shows stage, gate and moves to the next stage", async () => {
    const user = userEvent.setup();
    let stage: StageState = state();
    const f = setup("prototype", {
      [`GET ${base}/stage`]: () => stage,
      [`GET ${base}/prototype`]: () => err(404, "no prototype yet"),
      [`POST ${base}/stage`]: () => {
        stage = state({ stage: "plan" }, { passed: false, reasons: ["no saved build plan"] });
        return stage;
      },
    });
    expect(await screen.findByText("Stage: Prototype")).toBeInTheDocument();
    expect(screen.getByText("Gate: overall 72.0 of 65.0 needed")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Move to Build plan" }));
    expect(await screen.findByText("Stage: Build plan")).toBeInTheDocument();
    expect(f.calls.find((c) => c.method === "POST")?.body).toEqual({ to: "plan" });
    expect(screen.getByText("no saved build plan")).toBeInTheDocument();
  });

  it.each([
    ["go", "Go", "good"],
    ["conditional", "Conditional", "warn"],
    ["no-go", "No-go", "crit"],
    ["needs-evidence", "Needs evidence", "warn"],
    ["incomplete", "Incomplete", "warn"],
  ] as const)("names the %s verdict in the gate status", async (verdict, label, tone) => {
    setup("prototype", {
      [`GET ${base}/stage`]: state({}, { verdict, passed: verdict === "go", overall: 6.1, threshold: 6.5, reasons: verdict === "go" ? [] : ["Example reason"] }),
      [`GET ${base}/prototype`]: () => err(404, "no prototype yet"),
    });
    const gate = await screen.findByText(`Gate: ${label}, overall 6.1 of 6.5 needed`);
    expect(gate.closest("[data-tone]")).toHaveAttribute("data-tone", tone);
  });

  it("shows coverage, not a decided score, for an incomplete gate", async () => {
    setup("prototype", {
      [`GET ${base}/stage`]: state({}, { verdict: "incomplete", passed: false, overall: 7, assessed: 1, total: 9, reasons: ["Example reason"] }),
      [`GET ${base}/prototype`]: () => err(404, "no prototype yet"),
    });
    expect(await screen.findByText("Gate: Incomplete, 1 of 9 dimensions assessed (provisional overall 7.0)")).toBeInTheDocument();
  });

  it("formats the gate overall and threshold, never a raw float", async () => {
    setup("prototype", {
      [`GET ${base}/stage`]: state({}, { verdict: "conditional", passed: false, overall: 6.333333333333333, threshold: 6.5, reasons: ["Example reason"] }),
      [`GET ${base}/prototype`]: () => err(404, "no prototype yet"),
    });
    expect(await screen.findByText("Gate: Conditional, overall 6.3 of 6.5 needed")).toBeInTheDocument();
  });

  it("shows blocking reasons and 409 reasons inline", async () => {
    const user = userEvent.setup();
    setup("prototype", {
      [`GET ${base}/stage`]: state({}, { passed: false, reasons: ["no saved build plan"] }),
      [`GET ${base}/prototype`]: () => err(404, "no prototype yet"),
      [`POST ${base}/stage`]: () => err(409, "no saved build plan", { violations: ["no saved build plan", "second reason"] }),
    });
    expect(await screen.findByText("Blocking the move to Build plan:")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Move to Build plan" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Not possible right now: no saved build plan");
    expect(within(alert).getByText("second reason")).toBeInTheDocument();
  });

  it("has no move button at the final stage", async () => {
    setup("launch", {
      [`GET ${base}/stage`]: state({ stage: "launch" }, { passed: false, reasons: ["final stage"] }),
      [`GET ${base}/launch`]: { ideaId: FIXTURE_IDEA_ID, createdAt: "2026-01-01T00:00:00.000Z", files: [], format: "zip" },
    });
    expect(await screen.findByText("Final stage.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Move to/ })).not.toBeInTheDocument();
  });
});

describe("prototype", () => {
  const empty = { [`GET ${base}/stage`]: state(), [`GET ${base}/prototype`]: () => err(404, "no prototype yet") };

  it("generates: pending state, then the spec as plain text", async () => {
    const user = userEvent.setup();
    let release!: (r: Response) => void;
    let saved: PrototypeSpec | null = null;
    setup("prototype", {
      [`GET ${base}/stage`]: state(),
      [`GET ${base}/prototype`]: () => (saved ? saved : err(404, "no prototype yet")),
      [`POST ${base}/prototype`]: () =>
        new Promise<Response>((res) => {
          release = (r) => {
            saved = spec();
            res(r);
          };
        }),
    });
    await user.click(await screen.findByRole("button", { name: "Generate prototype spec" }));
    expect(await screen.findByText(/up to a minute/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Generate prototype spec/ })).toBeDisabled();
    release(json(spec(), 201));
    expect(await screen.findByText("Example feature")).toBeInTheDocument();
    expect(screen.getByText("Example summary <b>not html</b>")).toBeInTheDocument();
    expect(screen.getByText("must")).toBeInTheDocument();
    expect(screen.getByText("Button A")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Regenerate" })).toBeInTheDocument();
  });

  it.each([
    [409, "a generation for this idea is already running", /already running/],
    [429, "daily token budget reached", /daily token budget/],
    [502, "stage generator unreachable", /generator failed/],
    [504, "generation timed out", /timed out/],
    [503, "no model provider available", /No model provider is available/],
  ])("maps %i to a fixed text", async (status, error, re) => {
    const user = userEvent.setup();
    setup("prototype", { ...empty, [`POST ${base}/prototype`]: () => err(status, error) });
    await user.click(await screen.findByRole("button", { name: "Generate prototype spec" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(re);
    // button usable again
    expect(screen.getByRole("button", { name: "Generate prototype spec" })).toBeEnabled();
    if (status === 503 || status === 429) {
      await user.click(screen.getByRole("link", { name: "Open Settings" }));
      expect(await screen.findByText("settings page")).toBeInTheDocument();
    } else expect(screen.queryByRole("link", { name: "Open Settings" })).not.toBeInTheDocument();
  });

  it("edits and PUTs the spec; shows 422 violations inline", async () => {
    const user = userEvent.setup();
    let put: PrototypeSpec | undefined;
    let fail = true;
    setup("prototype", {
      [`GET ${base}/stage`]: state(),
      [`GET ${base}/prototype`]: () => put ?? spec(),
      [`PUT ${base}/prototype`]: ({ body }) => {
        if (fail) return err(422, "duplicate ids", { violations: ["duplicate feature id f1"] });
        put = { ...(body as PrototypeSpec), version: 3 };
        return put;
      },
    });
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const form = screen.getByRole("form", { name: "Edit prototype" });
    await user.clear(within(form).getByLabelText("Summary"));
    await user.type(within(form).getByLabelText("Summary"), "New summary");
    await user.click(within(form).getByRole("button", { name: "Remove feature 2" }));
    await user.click(within(form).getByRole("button", { name: "Add feature" }));
    const f2 = within(form).getByRole("group", { name: "Feature 2" });
    await user.type(within(f2).getByLabelText("Title"), "Added feature");
    await user.selectOptions(within(f2).getByLabelText("Priority"), "could");
    await user.click(within(form).getByRole("button", { name: "Save prototype" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("duplicate feature id f1");
    fail = false;
    await user.click(within(form).getByRole("button", { name: "Save prototype" }));
    await waitFor(() => expect(screen.queryByRole("form", { name: "Edit prototype" })).not.toBeInTheDocument());
    expect(put?.summary).toBe("New summary");
    expect(put?.features.map((f) => f.title)).toEqual(["Example feature", "Added feature"]);
    expect(put?.features[1]?.priority).toBe("could");
    expect(put?.screens[0]?.elements).toEqual(["Button A", "List B"]);
    expect(await screen.findByText("Version 3")).toBeInTheDocument();
  });

  it("bounds the rows at the schema limits", async () => {
    const user = userEvent.setup();
    const many = Array.from({ length: 50 }, (_, i) => ({ id: `f${i}`, title: `T${i}`, description: "d", priority: "must" as const }));
    setup("prototype", { [`GET ${base}/stage`]: state(), [`GET ${base}/prototype`]: spec({ features: many }) });
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    expect(screen.getByRole("button", { name: "Add feature" })).toBeDisabled();
  });
});

describe("build plan", () => {
  it("renders phases, stack, staffing and the finance block verbatim", async () => {
    setup("plan", { [`GET ${base}/stage`]: state({ stage: "plan" }), [`GET ${base}/plan`]: plan() });
    const fin = await screen.findByRole("region", { name: "Finance engine output" });
    expect(within(fin).getByText("Runway (months)")).toBeInTheDocument();
    expect(within(fin).getByText("14.5")).toBeInTheDocument(); // JSON number as stored, no formatting
    expect(within(fin).getByText("1200.00")).toBeInTheDocument();
    expect(within(fin).getByText('{"a":1}')).toBeInTheDocument();
    expect(screen.getByText("Example phase")).toBeInTheDocument();
    expect(screen.getByText("Example choice")).toBeInTheDocument();
    expect(screen.getByText("Engineer")).toBeInTheDocument();
    expect(screen.queryByText(/newer prototype/)).not.toBeInTheDocument();
  });

  it("omits the finance block when absent", async () => {
    const { finance: _f, ...noFin } = plan();
    setup("plan", { [`GET ${base}/stage`]: state({ stage: "plan" }), [`GET ${base}/plan`]: noFin });
    await screen.findByText("Example phase");
    expect(screen.queryByText("Finance engine output")).not.toBeInTheDocument();
  });

  it("generates when missing; a 409 shows the server reason", async () => {
    const user = userEvent.setup();
    setup("plan", {
      [`GET ${base}/stage`]: state({ stage: "plan" }),
      [`GET ${base}/plan`]: () => err(404, "no build plan yet"),
      [`POST ${base}/plan`]: () => err(409, "no saved prototype spec", { violations: ["generate or save a prototype first"] }),
    });
    await user.click(await screen.findByRole("button", { name: "Generate build plan" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("no saved prototype spec");
    expect(alert).toHaveTextContent("generate or save a prototype first");
  });

  it("edits phases and PUTs without finance; 422 inline", async () => {
    const user = userEvent.setup();
    let body: BuildPlan | undefined;
    setup("plan", {
      [`GET ${base}/stage`]: state({ stage: "plan" }),
      [`GET ${base}/plan`]: plan(),
      [`PUT ${base}/plan`]: (r: { body: unknown }) => {
        body = r.body as BuildPlan;
        return body.phases[0]?.weeks === 12 ? plan({ version: 2 }) : err(422, "duplicate ids", { violations: ["duplicate phase id p1"] });
      },
    });
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const form = screen.getByRole("form", { name: "Edit build plan" });
    await user.click(within(form).getByRole("button", { name: "Save plan" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("duplicate phase id p1");
    expect(body && "finance" in body).toBe(false);
    const phase = within(form).getByRole("group", { name: "Phase 1" });
    const weeks = within(phase).getByLabelText("Weeks");
    await user.clear(weeks); // clearing must not snap back to the minimum
    expect(weeks).toHaveValue(null);
    await user.type(weeks, "12");
    expect(weeks).toHaveValue(12);
    await user.type(within(phase).getByLabelText("Deliverables (one per line)"), "\nDeliverable two");
    await user.click(within(form).getByRole("button", { name: "Save plan" }));
    await waitFor(() => expect(screen.queryByRole("form")).not.toBeInTheDocument());
    expect(body?.phases[0]?.deliverables).toEqual(["Deliverable one", "Deliverable two"]);
    expect(body?.staffing[0]?.source).toBe("hire");
  });
});

describe("launch", () => {
  const manifest = { ideaId: FIXTURE_IDEA_ID, createdAt: "2026-01-01T00:00:00.000Z", format: "zip", files: [{ path: "README.md", bytes: 120 }, { path: "docs/plan.md", bytes: 4096 }] };
  let create: ReturnType<typeof vi.fn>;
  let revoke: ReturnType<typeof vi.fn>;
  let clicked: string[];
  beforeEach(() => {
    create = vi.fn(() => "blob:fake");
    revoke = vi.fn();
    clicked = [];
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this.download);
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("does not fetch the bundle before the launch stage; shows the locked notice", async () => {
    const f = setup("launch", {
      [`GET ${base}/stage`]: state({ stage: "plan" }, { passed: true, reasons: [] }),
      [`GET ${base}/launch`]: manifest,
    });
    expect(await screen.findByText(/Exporting opens once the idea reaches the Launch stage/)).toBeInTheDocument();
    expect(f.calls.some((c) => c.url.startsWith(`${base}/launch`))).toBe(false);
    expect(screen.getByRole("button", { name: /Download zip/ })).toBeDisabled();
  });

  it("lists the manifest and downloads zip with the server filename, revoking the URL", async () => {
    const user = userEvent.setup();
    const f = setup("launch", {
      [`GET ${base}/stage`]: state({ stage: "launch" }),
      [`GET ${base}/launch`]: manifest,
      [`GET ${base}/launch/export`]: () => new Response("zipbytes", { headers: { "content-disposition": 'attachment; filename="example-launch.zip"', "content-type": "application/zip" } }),
    });
    expect(await screen.findByText("README.md")).toBeInTheDocument();
    expect(screen.getByText("4,096")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Download zip" }));
    await waitFor(() => expect(clicked).toEqual(["example-launch.zip"]));
    expect(revoke).not.toHaveBeenCalled();
    vi.advanceTimersByTime(REVOKE_AFTER_MS);
    expect(revoke).toHaveBeenCalledWith("blob:fake");
    expect(create).toHaveBeenCalledTimes(1);
    expect(f.calls.some((c) => c.url === `${base}/launch/export?format=zip`)).toBe(true);
  });

  it("downloads markdown and falls back to <idea>.md", async () => {
    const user = userEvent.setup();
    const f = setup("launch", {
      [`GET ${base}/stage`]: state({ stage: "launch" }),
      [`GET ${base}/launch`]: manifest,
      [`GET ${base}/launch/export`]: () => new Response("# md"),
    });
    await user.click(await screen.findByRole("button", { name: "Download markdown" }));
    await waitFor(() => expect(clicked).toEqual([`${FIXTURE_IDEA_ID}.md`]));
    expect(f.calls.some((c) => c.url.endsWith("format=markdown"))).toBe(true);
    vi.advanceTimersByTime(REVOKE_AFTER_MS);
    expect(revoke).toHaveBeenCalled();
  });

  it("shows why the bundle is not ready and download errors", async () => {
    const user = userEvent.setup();
    setup("launch", {
      [`GET ${base}/stage`]: state({ stage: "launch" }),
      [`GET ${base}/launch`]: () => err(409, "launch bundle is not ready", { violations: ["no saved build plan"] }),
      [`GET ${base}/launch/export`]: () => err(409, "launch bundle is not ready", { violations: ["no saved build plan"] }),
    });
    expect(await screen.findByText("Bundle not ready")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Download zip" }));
    await waitFor(() => expect(screen.getAllByRole("alert").length).toBe(2));
    expect(create).not.toHaveBeenCalled();
  });
});

describe("stage readiness", () => {
  it("explains the lock inline with a link to the report, and offers no Generate button", async () => {
    setup("prototype", { [`GET ${base}/stage`]: state({ stage: "dd" }), [`GET ${base}/prototype`]: () => err(404, "no prototype yet") });
    expect(await screen.findByText(/Generating opens once the idea reaches the Prototype stage/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open the report" })).toHaveAttribute("href", `/ideas/${FIXTURE_IDEA_ID}/report`);
    expect(screen.queryByRole("button", { name: "Generate prototype spec" })).not.toBeInTheDocument();
  });

  it("asks before Regenerate replaces the artefact", async () => {
    const user = userEvent.setup();
    const f = setup("prototype", { [`GET ${base}/stage`]: state(), [`GET ${base}/prototype`]: spec(), [`POST ${base}/prototype`]: () => spec({ version: 3 }) });
    await user.click(await screen.findByRole("button", { name: "Regenerate" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/including any edits/)).toBeInTheDocument();
    expect(f.calls.some((c) => c.method === "POST" && c.url.endsWith("/prototype"))).toBe(false);
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(f.calls.some((c) => c.method === "POST" && c.url.endsWith("/prototype"))).toBe(false);
    await user.click(screen.getByRole("button", { name: "Regenerate" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Regenerate" }));
    await waitFor(() => expect(f.calls.some((c) => c.method === "POST" && c.url.endsWith("/prototype"))).toBe(true));
  });
});

describe("download problems", () => {
  beforeEach(() => {
    Object.assign(URL, { createObjectURL: vi.fn(() => "blob:fake"), revokeObjectURL: vi.fn() });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it("a later successful download clears an earlier failure", async () => {
    const user = userEvent.setup();
    setup("launch", {
      [`GET ${base}/stage`]: state({ stage: "launch" }),
      [`GET ${base}/launch`]: { ideaId: FIXTURE_IDEA_ID, createdAt: "2026-01-01T00:00:00.000Z", format: "zip", files: [] },
      [`GET ${base}/launch/export`]: (r: { url?: string }) => (String(r.url ?? "").includes("format=zip") ? err(409, "zip refused") : new Response("# md")),
    });
    await user.click(await screen.findByRole("button", { name: "Download zip" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Download markdown" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  });
});

describe("artefact basis", () => {
  it("shows what the plan was built from and warns when it is stale", async () => {
    setup("plan", {
      [`GET ${base}/stage`]: state({ stage: "plan", artifacts: { plan: { version: 1, basedOnPrototype: 2, basedOnReport: 5, stale: true } } }),
      [`GET ${base}/plan`]: plan(),
    });
    expect(await screen.findByText("Version 1, built from prototype v2 and report v5.")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("A newer prototype or report exists");
  });

  it("ignores basis data that describes a different version", async () => {
    setup("prototype", {
      [`GET ${base}/stage`]: state({ artifacts: { prototype: { version: 1, basedOnReport: 4, stale: true } } }),
      [`GET ${base}/prototype`]: spec(),
    });
    expect(await screen.findByText("Version 2")).toBeInTheDocument();
    expect(screen.queryByText(/A newer report exists/)).toBeNull();
  });
});

describe("anchors", () => {
  it("every new anchor is valid; only edit toggles are read-only", async () => {
    const user = userEvent.setup();
    setup("prototype", { [`GET ${base}/stage`]: state(), [`GET ${base}/prototype`]: spec() });
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const found = Array.from(document.querySelectorAll("[data-anchor]")).map((e) => e.getAttribute("data-anchor") ?? "");
    expect(found).toEqual(expect.arrayContaining(["btn:move-stage", "btn:save-prototype"]));
    for (const a of found) expect(a).toMatch(ANCHOR_RE);
    for (const id of ["generate-prototype", "edit-prototype", "save-prototype", "generate-plan", "edit-plan", "save-plan", "move-stage", "export-zip", "export-markdown"]) {
      expect(`btn:${id}`).toMatch(ANCHOR_RE);
      expect(anchorWrites(`btn:${id}`, "click")).toBe(!id.startsWith("edit-"));
    }
  });
});

describe("unsaved changes guard", () => {
  function setupEditor(path: "prototype" | "plan") {
    const f = mockFetch({
      [`GET ${base}/stage`]: state({ stage: path }),
      [`GET ${base}/prototype`]: spec(),
      [`GET ${base}/plan`]: plan(),
    } as never);
    fetchRef.current = f;
    render(
      <MemoryRouter initialEntries={[`/ideas/${FIXTURE_IDEA_ID}/${path}`]}>
        <Link to="/settings">Go to settings</Link>
        <Routes>
          <Route path="ideas/:ideaId/prototype" element={<Prototype />} />
          <Route path="ideas/:ideaId/plan" element={<Plan />} />
          <Route path="settings" element={<p>settings page</p>} />
        </Routes>
      </MemoryRouter>,
    );
  }

  it("asks before leaving the prototype editor with edits, and Keep editing stays", async () => {
    const user = userEvent.setup();
    setupEditor("prototype");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.type(screen.getByLabelText("Summary"), " more");
    await user.click(screen.getByRole("link", { name: "Go to settings" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent("Discard changes?");
    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.queryByText("settings page")).not.toBeInTheDocument();
    expect(screen.getByRole("form", { name: "Edit prototype" })).toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: "Go to settings" }));
    await user.click(await screen.findByRole("button", { name: "Discard changes" }));
    expect(await screen.findByText("settings page")).toBeInTheDocument();
  });

  it("guards the plan editor too, and does not interfere when nothing changed", async () => {
    const user = userEvent.setup();
    setupEditor("plan");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.click(screen.getByRole("link", { name: "Go to settings" }));
    expect(await screen.findByText("settings page")).toBeInTheDocument(); // pristine: no dialog
  });

  it("asks in the plan editor once it is dirty and warns on reload", async () => {
    const user = userEvent.setup();
    setupEditor("plan");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const ev = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
    await user.type(within(screen.getByRole("group", { name: "Phase 1" })).getByLabelText("Name"), "x");
    const dirty = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(dirty);
    expect(dirty.defaultPrevented).toBe(true);
    await user.click(screen.getByRole("link", { name: "Go to settings" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent("Discard changes?");
  });
});
