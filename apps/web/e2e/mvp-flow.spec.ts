import { expect, test, type Page } from "@playwright/test";

const TEST_KEY = "sk-test-0000000000000000";
const anchor = (a: string) => `[data-anchor="${a}"]`;

test.skip(!process.env.MYE_E2E, "set MYE_E2E=1 to run the browser end-to-end test");
test.use({ baseURL: process.env.MYE_E2E_BASE_URL });

async function pageText(page: Page): Promise<string> {
  return page.evaluate(() => document.body.innerText + "\n" + [...document.querySelectorAll("input, textarea")].map((e) => (e as HTMLInputElement).value).join("\n"));
}

test("MVP flow: settings -> idea -> run -> report -> versions", async ({ page }) => {
  const mockUrl = process.env.MYE_E2E_MOCK_URL;
  expect(mockUrl, "global setup did not start the mock model server").toBeTruthy();

  // 1. Settings: provider, test connection, tiers, search off.
  await page.goto("/settings");
  await expect(page.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
  await page.getByRole("button", { name: "Add provider" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").fill("Mock");
  await dialog.getByLabel("ID", { exact: true }).fill("mock");
  await dialog.getByLabel("Protocol").selectOption("openai");
  await dialog.getByLabel("Base URL").fill(`${mockUrl}/v1`);
  await dialog.getByLabel("API key").fill(TEST_KEY);
  await dialog.getByRole("button", { name: "Save provider" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("list", { name: "Providers" }).getByRole("heading", { name: "Mock" })).toBeVisible();
  // The key is never shown again: only the last four characters.
  expect(await pageText(page)).not.toContain(TEST_KEY);
  await expect(page.getByText("•••• 0000")).toBeVisible();

  await page.locator(anchor("btn:test-connection:mock")).click();
  await expect(page.getByText("Connection ok")).toBeVisible();
  await expect(page.getByText("mock-small, mock-large")).toBeVisible();

  for (const tier of ["fast", "standard", "deep"]) {
    await page.getByLabel(`${tier} provider`, { exact: true }).selectOption("mock");
    await page.getByLabel(`${tier} model`, { exact: true }).selectOption("mock-small");
  }
  await page.getByLabel("Backend").selectOption("off");
  await page.locator(anchor("btn:save-settings")).click();
  await expect(page.getByText(/^Saved /i)).toBeVisible();
  await expect(page.locator(anchor("btn:save-settings"))).toBeDisabled();
  await page.reload();
  for (const tier of ["fast", "standard", "deep"]) {
    await expect(page.getByLabel(`${tier} provider`, { exact: true })).toHaveValue("mock");
  }
  await expect(page.getByLabel("Backend")).toHaveValue("off");
  expect(await pageText(page)).not.toContain(TEST_KEY);

  // 2. Workspace: new idea.
  await page.locator(anchor("stage:workspace")).click();
  await page.locator(anchor("btn:new-idea")).click();
  await page.getByLabel("Your idea").fill("A generic example service that matches surplus goods with nearby buyers.");
  await page.locator(anchor("scn:market:GB")).click();
  await page.locator(anchor("scn:funding:angel")).click();
  await page.locator(anchor("btn:start-run")).click();

  // 3. Desk: wait until the run is done.
  await expect(page).toHaveURL(/\/ideas\/[^/]+\/desk\?run=/);
  const header = page.locator('header[aria-label="Run"]');
  await expect(header.getByText("done", { exact: true })).toBeVisible({ timeout: 90_000 });
  await expect
    .poll(
      () =>
        page.locator('[data-anchor^="persona:"] .desk-persona-toggle').evaluateAll((els) =>
          els.map((e) => (e.lastElementChild as HTMLElement | null)?.innerText.trim() ?? "").filter((s) => s === "queued" || s === "running").length,
        ),
      { timeout: 30_000 },
    )
    .toBe(0);
  expect(await page.locator('[data-anchor^="persona:"]').count()).toBeGreaterThan(0);
  const totals = page.getByRole("group", { name: "Run totals" }).or(page.getByLabel("Run totals"));
  await expect(totals.locator("dd").first()).not.toHaveText("-");

  // 4. Report.
  await page.getByRole("link", { name: "View report" }).click();
  await expect(page).toHaveURL(/\/report$/);
  await expect(page.locator(anchor("kpi:overall"))).toBeVisible();
  expect(await page.locator('[data-anchor^="dim:"]').count()).toBeGreaterThan(0);
  await page.getByRole("tab", { name: "Sources" }).click();
  await expect(page.getByRole("tabpanel")).toBeVisible();

  // 5. Versions.
  await page.locator(anchor("stage:versions")).click();
  await expect(page).toHaveURL(/\/versions$/);
  await expect.poll(() => page.getByRole("list", { name: "Versions" }).getByRole("listitem").count()).toBeGreaterThanOrEqual(2);
  await page.locator(anchor("btn:show-change")).click();
  await expect(page.getByLabel(/^Changes from version \d+ to \d+$/)).toBeVisible();
});
