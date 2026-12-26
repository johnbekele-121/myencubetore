import { expect, test, type Page } from "@playwright/test";

const anchor = (a: string) => `[data-anchor="${a}"]`;

test.skip(!process.env.MYE_E2E, "set MYE_E2E=1 to run the browser end-to-end tests");
test.use({ baseURL: process.env.MYE_E2E_BASE_URL });

// Made-up text. The mock model turns every "<N> years of <X>" sentence into one Skill fact (tools/mock-llm.mjs), and the
// review pass raises a `conflict` for the same subject with different N and a `duplicate` for a repeated sentence.
const TEXT = "Six years of rust programming. Two years of rust programming. Four years of data modeling. Four years of data modeling.";
const CONFLICT = "different number of years";
const DUPLICATE = "appears twice";

const questionsTab = (page: Page) => page.locator(anchor("tab:profile-questions"));
const card = (page: Page, text: string) => page.locator(".pq-card", { hasText: text });

test("profile questions: import raises a conflict and a duplicate, gate, answer, skip, reload", async ({ page }) => {
  const problems: string[] = [];
  page.on("pageerror", (e) => problems.push(`page error: ${e.message.slice(0, 200)}`));
  page.on("response", (r) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith("/v1/") && r.status() >= 400) problems.push(`${r.request().method()} ${u.pathname} -> ${r.status()}`);
  });

  // 0. The mock model server and a configured provider come from mvp-flow.spec.ts (same platform); configure here if it did not run first.
  const mockUrl = process.env.MYE_E2E_MOCK_URL;
  expect(mockUrl, "global setup did not start the mock model server").toBeTruthy();
  const setup = await page.request.get("/v1/settings");
  const hasMock = ((await setup.json()).providers ?? []).some((p: { id: string }) => p.id === "mock");
  if (!hasMock) {
    const origin = { origin: process.env.MYE_E2E_BASE_URL ?? "" };
    const key = "sk-test-0000000000000000";
    expect((await page.request.post("/v1/settings/providers", { headers: origin, data: { id: "mock", name: "Mock", protocol: "openai", baseUrl: `${mockUrl}/v1`, apiKey: key } })).ok()).toBe(true);
    const route = { providerId: "mock", model: "mock-small", fallbacks: [] };
    expect((await page.request.put("/v1/settings/tiers", { headers: origin, data: { fast: route, standard: route, deep: route } })).ok()).toBe(true);
  }

  // 1. Import from the Import tab.
  await page.goto("/profile");
  await page.locator(anchor("tab:profile-import")).click();
  await page.getByLabel("Text to import").fill(TEXT);
  await page.locator(anchor("btn:import-profile")).click();
  await expect(page.getByText("Saved. Processing in the background")).toBeVisible();

  // 2. Two questions: the count shows on the tab and on the Profile item in the sidebar; the import row links to them.
  await expect(questionsTab(page)).toHaveText("Needs your input (2)", { timeout: 60_000 });
  await expect(page.getByRole("link", { name: /Profile.*2 questions need your input/ })).toBeVisible();
  await expect(page.getByRole("link", { name: "2 questions", exact: true })).toBeVisible();

  // 3. Facts tab: a fact under an open question cannot be confirmed, and says why.
  await page.locator(anchor("tab:profile-facts")).click();
  const confirmSix = page.getByRole("button", { name: "Confirm: Six years of rust programming" });
  await expect(confirmSix).toBeDisabled();
  await expect(page.getByRole("link", { name: "Question open: Six years of rust programming" })).toBeVisible();
  await expect(confirmSix).toHaveAccessibleDescription("Answer the open question first.");
  await expect(page.getByRole("button", { name: "Remove: Six years of rust programming" })).toBeEnabled();

  // 4. Answer the conflict by choosing an option: the outcome sentence replaces the card where it was.
  await questionsTab(page).click();
  const conflict = card(page, CONFLICT);
  await expect(conflict.getByText("Six years of rust programming").first()).toBeVisible();
  await expect(conflict.getByRole("button", { name: "Save answer" })).toBeDisabled();
  await conflict.getByRole("radio", { name: /Keep the second/ }).check();
  await conflict.getByRole("button", { name: "Save answer" }).click();
  const outcome = page.locator(".pq-outcome", { hasText: "Answered" });
  await expect(outcome).toBeVisible();
  expect((await outcome.innerText()).replace("Answered", "").trim().length).toBeGreaterThan(5);
  await expect(questionsTab(page)).toHaveText("Needs your input (1)");

  // 5. The facts list reflects the correction: the first statement is gone, the second can be confirmed.
  await page.locator(anchor("tab:profile-facts")).click();
  await expect(page.getByText("Six years of rust programming")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Confirm: Two years of rust programming" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Confirm: Four years of data modeling" }).first()).toBeDisabled();

  // 6. Skip the duplicate: the facts stay and its gate lifts.
  await questionsTab(page).click();
  await card(page, DUPLICATE).getByRole("button", { name: /^Skip/ }).click();
  await expect(page.locator(".pq-outcome", { hasText: "Skipped" })).toBeVisible();
  await expect(questionsTab(page)).toHaveText("Needs your input");
  await expect(page.getByRole("link", { name: /Profile.*questions? needs? your input/ })).toHaveCount(0);
  await page.locator(anchor("tab:profile-facts")).click();
  await expect(page.getByText("Four years of data modeling")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Confirm: Four years of data modeling" }).first()).toBeEnabled();

  // 7. After a reload nothing is open and both questions sit under "Answered".
  await page.reload();
  await expect(questionsTab(page)).toHaveText("Needs your input");
  await questionsTab(page).click();
  await expect(page.getByText("Nothing needs your input right now.")).toBeVisible();
  const history = page.locator("details.pq-history");
  await expect(history.locator("summary")).toHaveText("Answered (2)");
  await history.locator("summary").click();
  await expect(history.getByText("Skipped.", { exact: false })).toBeVisible();
  await expect(history.getByText(/different number of years/)).toBeVisible();

  expect(problems, problems.join("\n")).toEqual([]);
});
