import { expect, test, type Page, type PlaywrightTestArgs } from "@playwright/test";
import { axeProblems, responsiveProblems, type Ctx } from "./a11y-checks";

const TEST_KEY = "sk-test-0000000000000000";

test.skip(!process.env.MYE_E2E, "set MYE_E2E=1 to run the browser end-to-end tests");
test.use({ baseURL: process.env.MYE_E2E_BASE_URL });

interface Route {
  name: string;
  path: (ideaId: string) => string;
  tab?: string; // profile tab anchor to click after load
}
const idea = (p: string) => (id: string) => `/ideas/${id}/${p}`;
const ROUTES: Route[] = [
  { name: "workspace", path: () => "/" },
  { name: "desk", path: idea("desk") },
  { name: "report", path: idea("report") },
  { name: "versions", path: idea("versions") },
  { name: "qa", path: idea("qa") },
  ...["facts", "import", "graph", "coverage", "context"].map((t) => ({ name: `profile-${t}`, path: () => "/profile", tab: `tab:profile-${t}` })),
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

let ideaId = "";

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
  const raw = "A generic example service that matches surplus goods with nearby buyers.";
  const created = await ok(await api.post("/v1/ideas", { data: { raw } }), "idea");
  ideaId = created.id;
  const run = await ok(await api.post("/v1/runs", { data: { ideaId, raw, scenario: { market: "GB", funding: "angel" } } }), "run");
  await expect
    .poll(async () => (await (await api.get(`/v1/runs/${run.runId}`)).json()).state, { timeout: 120_000, intervals: [1000] })
    .not.toBe("running");
  await ok(await api.post("/v1/profile/import", { data: { text: "I build backend software in Python. I know logistics and marketplace operations.", source: "paste" } }), "profile import");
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
  await page.goto(r.path(ideaId));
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
