import type { UiAction } from "@mye/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { anchorWrites } from "../../../anchors/writes";
import { MAX_STEPS, planSteps, runSteps, type ExecutorHooks, type StepStatus } from "./executor";

const instant = async () => {};
const act = (step: number, kind: UiAction["kind"], anchor: string, extra: Partial<UiAction> = {}): UiAction => ({ step, kind, anchor, label: `step ${step}`, ...extra });

function el<K extends keyof HTMLElementTagNameMap>(tag: K, anchor: string, init?: (e: HTMLElementTagNameMap[K]) => void) {
  const e = document.createElement(tag);
  e.setAttribute("data-anchor", anchor);
  init?.(e);
  document.body.appendChild(e);
  return e;
}

function harness(over: Partial<ExecutorHooks> = {}) {
  const statuses: [number, StepStatus][] = [];
  const cursor: ({ left: number } | null)[] = [];
  const hooks: ExecutorHooks = {
    moveCursor: (r) => cursor.push(r),
    confirm: async () => true,
    onStep: (s, st) => statuses.push([s, st]),
    sleep: instant,
    timings: { waitMs: 100 },
    reducedMotion: false,
    ...over,
  };
  return { hooks, statuses, cursor, final: () => Object.fromEntries(statuses.map(([s, st]) => [s, st])) as Record<number, StepStatus> };
}

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("executor", () => {
  it("navigates (click on a nav anchor), waits for the next screen's anchor, then clicks it", async () => {
    const clicked = vi.fn();
    el("a", "stage:report", (a) =>
      a.addEventListener("click", () => {
        el("button", "btn:show-change", (b) => b.addEventListener("click", clicked));
      }),
    );
    const h = harness();
    const res = await runSteps([act(0, "navigate", "stage:report"), act(1, "click", "btn:show-change")], h.hooks, new AbortController().signal);
    expect(res.map((r) => r.status)).toEqual(["done", "done"]);
    expect(clicked).toHaveBeenCalledOnce();
    expect(h.cursor.at(-1)).toBeNull(); // cursor hidden at the end
    expect(h.cursor.some((r) => r !== null)).toBe(true);
  });

  it("skips a missing or invalid anchor with a note and carries on", async () => {
    const clicked = vi.fn();
    el("button", "btn:ok", (b) => b.addEventListener("click", clicked));
    const h = harness();
    const res = await runSteps([act(0, "click", "btn:nope"), act(1, "click", "not an anchor"), act(2, "click", "btn:ok")], h.hooks, new AbortController().signal);
    expect(res.map((r) => r.status)).toEqual(["missing", "skipped", "done"]);
    expect(res[0]!.note).toMatch(/not on this page/);
    expect(clicked).toHaveBeenCalledOnce();
  });

  it("types into an input and a wrapped field, focuses, and selects", async () => {
    const input = el("input", "qa-input:q1");
    const wrap = el("div", "btn:wrap");
    const inner = document.createElement("textarea");
    wrap.appendChild(inner);
    const btn = el("button", "btn:f");
    const select = el("select", "btn:sel", (s) => {
      for (const v of ["a", "b"]) {
        const o = document.createElement("option");
        o.value = v;
        o.textContent = v;
        s.appendChild(o);
      }
    });
    const changed = vi.fn();
    select.addEventListener("change", changed);
    const h = harness();
    const res = await runSteps(
      [act(0, "type", "qa-input:q1", { text: "hello" }), act(1, "type", "btn:wrap", { text: "wrapped" }), act(2, "focus", "btn:f"), act(3, "select", "btn:sel", { value: "b" }), act(4, "select", "btn:sel", { value: "zzz" })],
      h.hooks,
      new AbortController().signal,
    );
    expect(res.map((r) => r.status)).toEqual(["done", "done", "done", "done", "failed"]);
    expect(input.value).toBe("hello");
    expect(inner.value).toBe("wrapped");
    expect(document.activeElement).toBe(btn);
    expect(select.value).toBe("b");
    expect(changed).toHaveBeenCalledOnce();
  });

  it("does not click a disabled target", async () => {
    el("button", "btn:off", (b) => (b.disabled = true));
    const h = harness();
    const res = await runSteps([act(0, "click", "btn:off")], h.hooks, new AbortController().signal);
    expect(res[0]).toMatchObject({ status: "failed", note: "target is disabled" });
  });

  it("requiresConfirm waits for the answer: nothing runs before Allow", async () => {
    const clicked = vi.fn();
    el("button", "btn:danger", (b) => b.addEventListener("click", clicked));
    let answer!: (v: boolean) => void;
    const h = harness({ confirm: () => new Promise<boolean>((r) => (answer = r)) });
    const p = runSteps([act(0, "click", "btn:danger", { requiresConfirm: true })], h.hooks, new AbortController().signal);
    await vi.waitFor(() => expect(h.final()[0]).toBe("confirm"));
    expect(clicked).not.toHaveBeenCalled();
    answer(true);
    const res = await p;
    expect(res[0]!.status).toBe("done");
    expect(clicked).toHaveBeenCalledOnce();
  });

  it("Skip on a confirm step skips it and the next step still runs", async () => {
    const danger = vi.fn();
    const safe = vi.fn();
    el("button", "btn:danger", (b) => b.addEventListener("click", danger));
    el("button", "btn:show-change", (b) => b.addEventListener("click", safe));
    const h = harness({ confirm: async () => false });
    const res = await runSteps([act(0, "click", "btn:danger", { requiresConfirm: true }), act(1, "click", "btn:show-change")], h.hooks, new AbortController().signal);
    expect(res.map((r) => r.status)).toEqual(["skipped", "done"]);
    expect(danger).not.toHaveBeenCalled();
    expect(safe).toHaveBeenCalledOnce();
  });

  it("stop cancels the remaining steps, including a pending confirm", async () => {
    const a = vi.fn();
    const b = vi.fn();
    el("button", "btn:new-idea", (x) => x.addEventListener("click", a));
    el("button", "btn:b", (x) => x.addEventListener("click", b));
    el("button", "btn:show-change", (x) => x.addEventListener("click", b));
    const ctl = new AbortController();
    const h = harness({ confirm: (_a, signal) => new Promise<boolean>((r) => signal.addEventListener("abort", () => r(false))) });
    const p = runSteps([act(0, "click", "btn:new-idea"), act(1, "click", "btn:b", { requiresConfirm: true }), act(2, "click", "btn:show-change")], h.hooks, ctl.signal);
    await vi.waitFor(() => expect(h.final()[1]).toBe("confirm"));
    ctl.abort();
    const res = await p;
    expect(res.map((r) => r.status)).toEqual(["done", "stopped", "stopped"]);
    expect(a).toHaveBeenCalledOnce();
    expect(b).not.toHaveBeenCalled();
  });

  it("under reduced motion the cursor does not travel and scrolling is instant", async () => {
    const target = el("button", "btn:ok");
    const scroll = vi.fn();
    target.scrollIntoView = scroll;
    const sleeps: number[] = [];
    const h = harness({ reducedMotion: true, timings: { travelMs: 900, settleMs: 5, gapMs: 0, waitMs: 0 }, sleep: async (ms) => void sleeps.push(ms) });
    await runSteps([act(0, "click", "btn:ok")], h.hooks, new AbortController().signal);
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ behavior: "auto" }));
    expect(sleeps).not.toContain(900);
    expect(sleeps).toContain(0);
    // and without it, it does travel and scrolls smoothly
    const sleeps2: number[] = [];
    const h2 = harness({ reducedMotion: false, timings: { travelMs: 900, settleMs: 5, gapMs: 0, waitMs: 0 }, sleep: async (ms) => void sleeps2.push(ms) });
    await runSteps([act(0, "click", "btn:ok")], h2.hooks, new AbortController().signal);
    expect(sleeps2).toContain(900);
    expect(scroll).toHaveBeenLastCalledWith(expect.objectContaining({ behavior: "smooth" }));
  });

  it("highlights the target only while acting", async () => {
    const t = el("button", "btn:ok");
    let during: string | null = null;
    t.addEventListener("click", () => (during = t.getAttribute("data-agent-target")));
    await runSteps([act(0, "click", "btn:ok")], harness().hooks, new AbortController().signal);
    expect(during).toBe("true");
    expect(t.hasAttribute("data-agent-target")).toBe(false);
  });

  it("plans at most 12 steps, ordered and de-duplicated", () => {
    const many = Array.from({ length: 20 }, (_, i) => act(19 - i, "click", "btn:x"));
    const plan = planSteps([...many, act(5, "click", "btn:y")]);
    expect(plan).toHaveLength(MAX_STEPS);
    expect(plan.map((a) => a.step)).toEqual(Array.from({ length: MAX_STEPS }, (_, i) => i));
    expect(plan[5]!.anchor).toBe("btn:x");
  });

  it("treats writes as needing Allow even when the server did not flag them", async () => {
    const start = vi.fn();
    const submit = vi.fn();
    const field = el("input", "qa-input:q1");
    el("button", "btn:start-run", (b) => b.addEventListener("click", start));
    el("button", "qa-submit:x", (b) => b.addEventListener("click", submit));
    const asked: string[] = [];
    const h = harness({ confirm: async (a) => (asked.push(a.anchor), false) });
    const res = await runSteps(
      [act(0, "click", "btn:start-run", { requiresConfirm: false }), act(1, "click", "qa-submit:x"), act(2, "type", "qa-input:q1", { text: "hi" })],
      h.hooks,
      new AbortController().signal,
    );
    expect(asked).toEqual(["btn:start-run", "qa-submit:x", "qa-input:q1"]);
    expect(res.map((r) => r.status)).toEqual(["skipped", "skipped", "skipped"]);
    expect(start).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(field.value).toBe("");
  });

  it("runs read-only navigation without asking", async () => {
    const clicked = vi.fn();
    el("a", "stage:report", (a) => a.addEventListener("click", clicked));
    const confirm = vi.fn(async () => false);
    const res = await runSteps([act(0, "navigate", "stage:report")], harness({ confirm }).hooks, new AbortController().signal);
    expect(res[0]!.status).toBe("done");
    expect(confirm).not.toHaveBeenCalled();
  });

  it("refuses chat's own controls", async () => {
    const clicked = vi.fn();
    el("button", "btn:chat-allow", (b) => b.addEventListener("click", clicked));
    const res = await runSteps([act(0, "click", "btn:chat-allow", { requiresConfirm: true })], harness().hooks, new AbortController().signal);
    expect(res[0]!.status).toBe("skipped");
    expect(clicked).not.toHaveBeenCalled();
  });

  it("anchorWrites allowlist", () => {
    for (const [a, k] of [["stage:report", "navigate"], ["tab:settings", "click"], ["btn:new-idea", "click"], ["btn:show-change", "click"], ["btn:edit-score-market", "click"], ["btn:show-rubric:market", "click"], ["btn:merge-facts", "click"], ["btn:open-chat", "click"], ["btn:export-pdf", "click"], ["btn:edit-idea", "click"], ["btn:show-idea:idea-1", "click"], ["btn:show-original", "click"], ["btn:show-document:d_0a1b2c3d", "click"], ["dim:market", "focus"], ["kpi:overall", "focus"], ["finding:market:1", "click"], ["source:1", "click"], ["persona:market", "click"], ["qa:q1", "click"], ["btn:open-brief:idea-1", "click"], ["btn:intake-edit:q3", "click"], ["btn:intake-cancel", "click"], ["intake:q2:angel", "click"], ["intake:q1:GB", "click"]] as const)
      expect(anchorWrites(a, k), `${a} ${k}`).toBe(false);
    for (const [a, k] of [["btn:start-run", "click"], ["btn:create-idea", "click"], ["btn:intake-next", "click"], ["btn:intake-finish", "click"], ["btn:intake-restart", "click"], ["btn:rerun-copy", "click"], ["intake:q3:other", "type"], ["intake:q1:country", "select"], ["scn:market:country", "select"], ["scn:funding:angel", "click"], ["btn:intake-edit:q3", "type"], ["btn:approve-prototype", "click"], ["btn:save-settings", "click"], ["btn:retry-document:d_0a1b2c3d", "click"], ["btn:delete-document:d_0a1b2c3d", "click"], ["btn:show-document", "type"], ["btn:show-change:x", "click"], ["qa-submit:x", "click"], ["qa-input:x", "type"], ["btn:new-idea", "type"], ["stage:report", "select"], ["bogus", "click"]] as const)
      expect(anchorWrites(a, k), `${a} ${k}`).toBe(true);
  });
});
