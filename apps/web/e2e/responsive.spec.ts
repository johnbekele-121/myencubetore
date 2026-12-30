import { expect, test, type Page, type PlaywrightTestArgs } from "@playwright/test";
import { axeProblems, responsiveProblems, type Ctx } from "./a11y-checks";

const TEST_KEY = "sk-test-0000000000000000";

test.skip(!process.env.MYE_E2E, "set MYE_E2E=1 to run the browser end-to-end tests");
test.use({ baseURL: process.env.MYE_E2E_BASE_URL });

/**
 * The seeded ideas: `main` has a full report (verdict Go), `partial` a run limited to two personas (verdict Incomplete),
 * `pending` waits on its first questions, `ready` has a ready brief and no run. `rescored` and `rescoreFailed` have a full report and
 * their one question answered, so the Q&A status line shows a finished re-score and a failed one (with Retry).
 */
interface Ids {
  main: string;
  partial: string;
  pending: string;
  ready: string;
  rescored: string;
  rescoreFailed: string;
}
interface Route {
  name: string;
  path: (ids: Ids) => string;
  tab?: string; // anchor to click after load (a profile tab, the rubric toggle)
}
const idea = (p: string) => (ids: Ids) => `/ideas/${ids.main}/${p}`;
const ROUTES: Route[] = [
  { name: "workspace", path: () => "/" },
  { name: "brief-questions", path: (ids) => `/ideas/${ids.pending}/brief` },
  { name: "brief-ready", path: (ids) => `/ideas/${ids.ready}/brief` },
  { name: "brief-rerun", path: idea("brief") },
  { name: "desk", path: idea("desk") },
  { name: "report", path: idea("report") },
  { name: "report-rubric", path: idea("report?tab=market-size"), tab: "btn:show-rubric:market" }, // a dimension page with its rubric open
  { name: "report-incomplete", path: (ids) => `/ideas/${ids.partial}/report` },
  { name: "versions-incomplete", path: (ids) => `/ideas/${ids.partial}/versions` },
  { name: "versions", path: idea("versions") },
  { name: "qa", path: idea("qa") },
  { name: "qa-rescore-done", path: (ids) => `/ideas/${ids.rescored}/qa` },
  { name: "qa-rescore-failed", path: (ids) => `/ideas/${ids.rescoreFailed}/qa` },
  { name: "desk-rescore", path: (ids) => `/ideas/${ids.rescored}/desk` },
  ...["questions", "facts", "import", "graph", "coverage", "context"].map((t) => ({ name: `profile-${t}`, path: () => "/profile", tab: `tab:profile-${t}` })),
  { name: "settings", path: () => "/settings" },
  { name: "prototype", path: idea("prototype") },
  { name: "plan", path: idea("plan") },
  { name: "launch", path: idea("launch") },
];
const VIEWPORTS = [
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 1440, height: 900 },
];
const THEMES = ["light", "dark"] as const;

const ids: Ids = { main: "", partial: "", pending: "", ready: "", rescored: "", rescoreFailed: "" };

/** Seeds once for the whole spec (the single test below), so a failing run does not re-seed per combination. */
async function seed(playwright: PlaywrightTestArgs["playwright"], baseURL: string | undefined): Promise<void> {
  const mockUrl = process.env.MYE_E2E_MOCK_URL;
  expect(mockUrl, "global setup did not start the mock model server").toBeTruthy();
  const api = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { origin: baseURL ?? "" } });
  const ok = async (r: Awaited<ReturnType<typeof api.get>>, what: string) => {
    expect(r.ok(), `${what}: HTTP ${r.status()}`).toBe(true);
    return r.json();
  };
  // 409 means mvp-flow.spec.ts already added the same mock provider to this shared platform.
  const prov = await api.post("/v1/settings/providers", { data: { id: "mock", name: "Mock", protocol: "openai", baseUrl: `${mockUrl}/v1`, apiKey: TEST_KEY } });
  if (prov.status() !== 409) await ok(prov, "provider");
  const route = { providerId: "mock", model: "mock-small", fallbacks: [] };
  await ok(await api.put("/v1/settings/tiers", { data: { fast: route, standard: route, deep: route } }), "tiers");
  await ok(await api.put("/v1/settings/search", { data: { backend: "off" } }), "search");
  // Drives the guided intake like the web does: answer every open question with its first option (the market with GB) until the brief is ready.
  type Question = { id: string; kind: string; options: { value: string }[] };
  type Exchange = { question: Question; answer?: unknown };
  const readyIdea = async (raw: string): Promise<string> => {
    const created = await ok(await api.post("/v1/ideas", { data: { raw } }), "idea");
    let state = await ok(await api.post(`/v1/ideas/${created.id}/intake`, { data: {} }), "intake start");
    for (let turn = 0; turn < 8 && state.status !== "ready"; turn++) {
      const answers = (state.exchanges as Exchange[])
        .filter((x) => !x.answer)
        .map(({ question: q }) => (q.kind === "country" ? { questionId: q.id, selected: ["GB"] } : q.options.length ? { questionId: q.id, selected: [q.options[0]?.value] } : { questionId: q.id, text: "A short example answer" }));
      state = await ok(await api.post(`/v1/ideas/${created.id}/intake`, { data: answers.length ? { answers } : {} }), "intake answer");
    }
    expect(state.status, "the brief should be ready").toBe("ready");
    return created.id;
  };
  const raw = "A generic example service that matches surplus goods with nearby buyers.";
  ids.main = await readyIdea(raw);
  const run = await ok(await api.post("/v1/runs", { data: { ideaId: ids.main } }), "run");
  await expect
    .poll(async () => (await (await api.get(`/v1/runs/${run.runId}`)).json()).state, { timeout: 120_000, intervals: [1000] })
    .not.toBe("running");
  // Two personas only: most dimensions stay unassessed, so the verdict is Incomplete and the decision block shows a non-Go state.
  ids.partial = await readyIdea("A generic example tool that books shared workshop space by the hour.");
  const part = await ok(await api.post("/v1/runs", { data: { ideaId: ids.partial, personas: ["intake", "market"] } }), "partial run");
  await expect
    .poll(async () => (await (await api.get(`/v1/runs/${part.runId}`)).json()).state, { timeout: 120_000, intervals: [1000] })
    .not.toBe("running");
  // Two more full reports, each with its one question answered: the re-score ends done in one, failed (the mock refuses the model call) in the other.
  const answered = async (raw: string, answer: string, status: string): Promise<string> => {
    const id = await readyIdea(raw);
    const r = await ok(await api.post("/v1/runs", { data: { ideaId: id } }), "run");
    await expect
      .poll(async () => (await (await api.get(`/v1/runs/${r.runId}`)).json()).state, { timeout: 120_000, intervals: [1000] })
      .not.toBe("running");
    const { questions } = (await ok(await api.get(`/v1/ideas/${id}/questions`), "questions")) as { questions: { id: string }[] };
    expect(questions.length, "the customer persona asks one question").toBeGreaterThan(0);
    await ok(await api.post(`/v1/ideas/${id}/answers`, { data: { questionId: questions[0]?.id, answer } }), "answer");
    await expect
      .poll(async () => ((await (await api.get(`/v1/ideas/${id}/questions`)).json()) as { questions: { rescore?: { status: string } }[] }).questions[0]?.rescore?.status, { timeout: 60_000, intervals: [500] })
      .toBe(status);
    return id;
  };
  ids.rescored = await answered("A generic example service that rents out spare camping gear.", "I interviewed twelve renters; nine said they would pay for a weekend rental.", "done");
  ids.rescoreFailed = await answered("A generic example service that lends out spare garden tools.", "I interviewed twelve neighbours; nine would borrow tools monthly. [mock:rescore-fail]", "failed");
  ids.ready = await readyIdea("A generic example marketplace for spare studio time.");
  const pending = await ok(await api.post("/v1/ideas", { data: { raw: "A generic example tool for tracking shared bicycle repairs." } }), "idea");
  await ok(await api.post(`/v1/ideas/${pending.id}/intake`, { data: {} }), "intake start");
  ids.pending = pending.id;
  await ok(await api.post("/v1/profile/import", { data: { text: "I build backend software in Python. I know logistics and marketplace operations.", source: "paste" } }), "profile import");
  // A conflict on one subject (the mock model turns each "<N> years of <X>" sentence into a fact) leaves one open profile question,
  // so the questions tab, the gated Confirm and the import row's question link are all on screen.
  await ok(await api.post("/v1/profile/import", { data: { text: "Five years of example bookkeeping. Three years of example bookkeeping.", source: "notes" } }), "profile import (conflict)");
  await expect
    .poll(async () => (await (await api.get("/v1/profile/questions?status=open")).json()).open, { timeout: 60_000, intervals: [500] })
    .toBeGreaterThan(0);
  await api.dispose();
}

/**
 * Documented empty states: the API answers 404 when nothing has been generated yet (services/api/src/stages.ts:
 * "no prototype yet", "no build plan yet"). Chrome logs these as console errors, so they are checked here on the
 * network instead. Everything else with status >= 400 fails, and any 5xx always fails.
 */
const EMPTY_STATES: { method: string; path: RegExp; status: number }[] = [
  { method: "GET", path: /^\/v1\/ideas\/[^/]+\/prototype$/, status: 404 },
  { method: "GET", path: /^\/v1\/ideas\/[^/]+\/plan$/, status: 404 },
];
const allowedStatus = (method: string, url: URL, status: number): boolean =>
  status < 500 && EMPTY_STATES.some((e) => e.method === method && e.status === status && e.path.test(url.pathname));

async function visit(page: Page, r: Route): Promise<void> {
  await page.goto(r.path(ids));
  await page.locator("h1").first().waitFor({ state: "attached", timeout: 5_000 }).catch(() => undefined); // a missing h1 is reported by the check
  if (r.tab) await page.locator(`[data-anchor="${r.tab}"]`).click();
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(150); // transitions and fonts settle
}

test("responsive and accessible: every route, 390/768/1440, light and dark", async ({ browser, playwright, baseURL }) => {
  test.setTimeout(240_000);
  await seed(playwright, baseURL);
  const problems: string[] = [];
  // The six width/theme combinations are independent browser contexts, so they run concurrently.
  const combos = VIEWPORTS.flatMap((vp) => THEMES.map((theme) => ({ vp, theme })));
  await Promise.all(
    combos.map(({ vp, theme }) =>
      test.step(`${vp.width}px ${theme}`, async () => {
        const context = await browser.newContext({ viewport: vp, colorScheme: theme, baseURL });
        await context.addInitScript((t) => localStorage.setItem("mye.theme", t), theme); // same key as src/app/theme.ts
        const page = await context.newPage();
        let current = "start";
        const tag = () => `[${current} @${vp.width} ${theme}]`;
        page.on("pageerror", (e) => problems.push(`${tag()} page error: ${e.message.slice(0, 200)}`));
        page.on("console", (m) => {
          // Chrome logs every non-2xx fetch as "Failed to load resource"; those are judged by the network check below.
          if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) problems.push(`${tag()} console error: ${m.text().slice(0, 200)}`);
        });
        page.on("response", (res) => {
          const url = new URL(res.url());
          if (!url.pathname.startsWith("/v1/") || res.status() < 400) return;
          if (allowedStatus(res.request().method(), url, res.status())) return;
          problems.push(`${tag()} network: ${res.request().method()} ${url.pathname}${url.search} -> ${res.status()}`);
        });
        try {
          for (const r of ROUTES) {
            current = r.name;
            const c: Ctx = { route: r.name, width: vp.width, theme };
            const before = problems.length;
            await visit(page, r);
            problems.push(...(await responsiveProblems(page, c)));
            if (vp.width === 1440) problems.push(...(await axeProblems(page, c)));
            if (problems.length > before) {
              await page.screenshot({ path: `test-results/responsive-${r.name}-${vp.width}-${theme}.png` }).catch(() => undefined);
            }
          }
        } finally {
          await context.close();
        }
      }),
    ),
  );
  expect(problems, `${problems.length} problems\n${problems.join("\n")}`).toEqual([]);
});
