import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
// @ts-expect-error plain ESM helpers without type declarations
import { MOCK_QUESTION, MOCK_THESIS } from "../../../tools/mock-llm.mjs";

const TEST_KEY = "sk-test-0000000000000000";
const anchor = (a: string) => `[data-anchor="${a}"]`;

test.skip(!process.env.MYE_E2E, "set MYE_E2E=1 to run the browser end-to-end test");
test.use({ baseURL: process.env.MYE_E2E_BASE_URL });

async function pageText(page: Page): Promise<string> {
  return page.evaluate(() => document.body.innerText + "\n" + [...document.querySelectorAll("input, textarea")].map((e) => (e as HTMLInputElement).value).join("\n"));
}

test("MVP flow: settings -> idea -> run -> report -> versions -> Q&A -> profile -> chat -> gate -> stages -> export", async ({ page }) => {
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
  await expect(page.getByRole("region", { name: "Provider list" }).getByRole("rowheader", { name: "Mock" })).toBeVisible();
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

  // 2. Workspace: new idea, then the guided brief (the mock model asks six questions in two turns, then the brief is ready).
  await page.locator(anchor("stage:workspace")).click();
  await page.locator(anchor("btn:new-idea")).click();
  await page.getByLabel("Your idea").fill("A generic example service that matches surplus goods with nearby buyers.");
  await page.locator(anchor("btn:create-idea")).click();
  await expect(page).toHaveURL(/\/ideas\/[^/]+\/brief$/);
  // scoped to the brief: the sidebar may list the new idea too, depending on when it refreshes
  await expect(page.getByRole("region", { name: "Idea brief" }).getByText("A generic example service that matches surplus goods with nearby buyers.")).toBeVisible();

  // turn 1: market (country), funding, problem. Continue stays disabled until all three are answered.
  const next = page.locator(anchor("btn:intake-next"));
  await expect(page.locator(anchor("intake:q1:country"))).toBeVisible({ timeout: 60_000 });
  await expect(next).toBeDisabled();
  await page.locator(anchor("intake:q1:country")).selectOption("GB");
  await page.locator(anchor("intake:q2:angel")).click();
  await expect(next).toBeDisabled();
  await page.locator(anchor("intake:q3:o1")).click();
  await expect(next).toBeEnabled();
  await next.click();

  // turn 2: customer, payer, stage ("I don't know yet").
  await expect(page.locator(anchor("intake:q4:o1"))).toBeVisible({ timeout: 60_000 });
  await expect(page.locator(anchor("btn:intake-edit:q3"))).toBeVisible(); // the first answers are collapsed with an Edit action
  await page.locator(anchor("intake:q4:o1")).click();
  await page.locator(anchor("intake:q5:o2")).click();
  await page.locator(anchor("intake:q6:unknown")).click();
  await next.click();

  // The brief is ready. Edit the problem answer to free text, save, and the conversation continues from the server's state.
  await expect(page.locator(anchor("btn:start-run"))).toBeVisible({ timeout: 60_000 });
  await page.locator(anchor("btn:intake-edit:q3")).click();
  await page.locator(anchor("intake:q3:other")).fill("Surplus goods are thrown away because nobody nearby knows they exist.");
  await expect(next).toHaveText("Save answer");
  await next.click();
  // the edit must change the brief itself, not only the transcript
  const summary = page.getByRole("region", { name: "Brief summary" });
  await expect(summary.getByText("Surplus goods are thrown away because nobody nearby knows they exist.")).toBeVisible({ timeout: 60_000 });
  await expect(page.locator(anchor("btn:start-run"))).toBeVisible({ timeout: 60_000 });

  // A reload resumes exactly here.
  await page.reload();
  await expect(page.locator(anchor("btn:start-run"))).toBeVisible({ timeout: 30_000 });
  await expect(page.locator(anchor("btn:intake-edit:q3"))).toBeVisible();
  await page.locator(anchor("btn:start-run")).click();

  // 3. Desk: wait until the run is done.
  await expect(page).toHaveURL(/\/ideas\/[^/]+\/desk\?run=/);
  const header = page.locator("header.mye-page-header");
  await expect(header.getByText("Done", { exact: true })).toBeVisible({ timeout: 90_000 });
  await expect(page.locator('[data-anchor^="persona:"][data-status="queued"], [data-anchor^="persona:"][data-status="running"]')).toHaveCount(0, { timeout: 30_000 });
  expect(await page.locator('[data-anchor^="persona:"]').count()).toBeGreaterThan(0);
  await expect(page.getByRole("group", { name: "Run totals" })).toContainText(/Tokens in\s*[\d,]+/);

  // 4. Report.
  await page.getByRole("link", { name: "View report" }).click();
  await expect(page).toHaveURL(/\/report(\?.*)?$/);
  // The decision block comes first: the mock personas scored every dimension 7 with cited sources, so the verdict is Go.
  const decision = page.getByRole("region", { name: "Decision" });
  await expect(decision).toHaveAttribute("data-verdict", "go");
  await expect(decision.locator(anchor("verdict:gate"))).toContainText("Go");
  await expect(decision.locator(anchor("kpi:overall"))).toContainText("7.0 / 10");
  await expect(decision).toContainText("High"); // confidence
  await expect(decision).toContainText("Weighted for angel funding"); // the lens answered in the brief
  await expect(decision.getByRole("heading", { name: "Blockers" })).toHaveCount(0);
  // The dimension table: nine rows, each scored 7 with cited evidence, one row expanded to its full rationale.
  const dims = page.getByRole("region", { name: "Dimensions" }).getByRole("table");
  expect(await page.locator('[data-anchor^="dim:"]').count()).toBe(9);
  await expect(dims).toBeVisible();
  const market = page.locator(`tr${anchor("dim:market")}`);
  await expect(market).toContainText(/7\s*Large/); // score 7, band "Large"
  await expect(market).toContainText("High"); // confidence
  await expect(market).toContainText("3 cited sources");
  await market.getByRole("button", { name: /^Show more rationale for / }).click();
  await expect(market.getByRole("button", { name: /^Show less rationale for / })).toHaveAttribute("aria-expanded", "true");
  // A dimension's own page: its score, band and the rubric on demand.
  await market.getByRole("button", { name: /^Show findings for / }).first().click();
  await expect(page.getByText(/^Scored 7 \(/)).toBeVisible();
  const rubricBtn = page.locator(anchor("btn:show-rubric:market"));
  await expect(rubricBtn).toHaveText("Show rubric");
  await rubricBtn.click();
  await expect(rubricBtn).toHaveText("Hide rubric");
  const rubric = page.getByRole("region", { name: /^Rubric for / });
  await expect(rubric.locator('[aria-current="true"]')).toHaveCount(1); // the band the score falls in
  await expect(rubric.getByText("Current band")).toBeVisible();
  await rubricBtn.click();
  await expect(rubric).toHaveCount(0);
  await page.getByRole("tab", { name: "Sources" }).click();
  await expect(page.getByRole("tabpanel")).toBeVisible();

  // 5. Versions.
  await page.locator(anchor("stage:versions")).click();
  await expect(page).toHaveURL(/\/versions(\?.*)?$/);
  await expect.poll(() => page.getByRole("region", { name: "Versions" }).getByRole("row").count()).toBeGreaterThanOrEqual(3); // header + 2 versions
  await page.locator(anchor("btn:show-change")).click();
  await expect(page.getByLabel(/^Changes from version \d+ to \d+$/)).toBeVisible();

  const ideaId = /\/ideas\/([^/]+)\//.exec(page.url())?.[1] ?? "";
  expect(ideaId).not.toBe("");

  // 6. Q&A: the customer persona asked one question during the run; answer it, see the verdict and the report update.
  await page.locator(anchor("stage:qa")).click();
  await expect(page).toHaveURL(/\/qa(\?.*)?$/);
  const card = page.getByRole("region", { name: "Question detail" }); // the selected question (the first open one)
  await expect(page.locator('[data-anchor^="qa:"]').first()).toBeVisible();
  await expect(card.getByRole("heading", { name: MOCK_QUESTION.question })).toBeVisible();
  await expect(card.getByText("open", { exact: true })).toBeVisible();
  await card.getByLabel("Your answer").fill("I interviewed twelve local shop owners; nine said they would list surplus weekly, and three said no.");
  await card.getByRole("button", { name: "Submit answer" }).click(); // model call: the evaluator
  await expect(card.getByText("Verdict: accepted")).toBeVisible({ timeout: 60_000 });
  await expect(card.getByRole("list", { name: "Checks" }).getByText("Pass")).toHaveCount(4);
  await expect(card.getByText(/Report updated to v\d+/)).toBeVisible();
  const answered = Number(/Report updated to v(\d+)/.exec(await card.innerText())?.[1]); // the version the answer's findings went into
  expect(answered).toBeGreaterThan(1);
  await expect(card.getByText("accepted", { exact: true }).first()).toBeVisible();

  // The accepted answer names a dimension (customer pull), so the persona that owns it re-checks that score: one status line, live.
  const recheck = card.getByRole("status", { name: "Score re-check" });
  await expect(recheck).toBeVisible();
  await expect(recheck).toContainText(/Re-checking the Customer pull score|Customer pull moved from 7 to 8/); // running, or already finished
  await expect(recheck).toContainText("Customer pull moved from 7 to 8", { timeout: 60_000 });
  await expect(recheck).toHaveAttribute("data-status", "done");
  await expect(recheck.getByRole("button", { name: "Retry" })).toHaveCount(0);
  const shown = recheck.getByRole("link", { name: `See what changed in v${answered + 1}` });
  await expect(shown).toBeVisible();
  await expect.poll(async () => (await shown.getAttribute("href"))?.endsWith(`/versions?from=${answered}&to=${answered + 1}`)).toBe(true);
  // the new version exists, written by the persona that owns the dimension, and it carries the new score
  const versions = (await (await page.request.get(`/v1/reports/${ideaId}/versions`)).json()) as { version: number; author: string }[];
  expect(versions.at(-1)).toMatchObject({ version: answered + 1, author: "persona:customer" });
  const rescored = (await (await page.request.get(`/v1/reports/${ideaId}/versions/latest`)).json()) as { report: { dimensions: { key: string; score: number }[] } };
  expect(rescored.report.dimensions.find((d) => d.key === "customer")?.score).toBe(8);
  expect(rescored.report.dimensions.filter((d) => d.score === 7)).toHaveLength(8); // only that one moved

  // The Report shows the new score.
  await recheck.getByRole("link", { name: "Show Customer pull in the report" }).click();
  await expect(page).toHaveURL(/\/report\?tab=customer-pull$/);
  await expect(page.getByText(/^Scored 8 \(/)).toBeVisible();
  await page.locator(anchor("stage:report")).click();
  await expect(page.locator(`tr${anchor("dim:customer")}`)).toContainText(/8\s/);
  await expect(page.locator(`tr${anchor("dim:market")}`)).toContainText(/7\s*Large/);
  // and the Versions page lists it
  await page.locator(anchor("stage:versions")).click();
  await expect.poll(() => page.getByRole("region", { name: "Versions" }).getByRole("row").count()).toBeGreaterThanOrEqual(answered + 2); // header + every version up to the re-score
  await page.locator(anchor("stage:qa")).click();
  await expect(page).toHaveURL(/\/qa(\?.*)?$/);

  // 7. Profile: import generic text, review the extracted facts, confirm one and see founder fit move.
  await page.locator(anchor("tab:profile")).click();
  await expect(page.getByRole("heading", { name: "Builder profile", level: 1 })).toBeVisible();
  const fit = async (): Promise<number> => {
    await page.locator(anchor("tab:profile-coverage")).click();
    const el = page.getByTestId("founder-fit");
    await expect(el).toBeVisible();
    return Number.parseFloat((await el.innerText()).split("/")[0] ?? "NaN");
  };
  const fitBefore = await fit();
  expect(Number.isFinite(fitBefore)).toBe(true);
  await page.locator(anchor("tab:profile-import")).click();
  await page.getByLabel("Text to import").fill("I build backend software in Python. I know logistics and marketplace operations.");
  await page.locator(anchor("btn:import-profile")).click(); // saved first, then extracted in the background
  await expect(page.getByText(/^Saved\. Processing in the background/)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByLabel("Text to import")).toHaveValue("");
  // A reload right after saving must not lose the document, whatever its status is by now.
  await page.reload();
  const docs = page.getByRole("region", { name: "Documents", exact: true });
  await expect(docs.getByRole("row")).toHaveCount(2); // header + the one document
  await expect(page.getByLabel("Text to import")).toHaveValue("");
  await expect(docs.getByText("done")).toBeVisible({ timeout: 60_000 }); // model call: extraction (after the sensitivity filter)
  await expect(docs.getByText(/2 facts proposed\./)).toBeVisible();
  await expect(docs.getByText(/2 sentences kept\./)).toBeVisible();
  // The kept text is available as plain text.
  await docs.getByRole("button", { name: /^Show text/ }).click();
  await expect(page.locator(".pf-doc-text")).toContainText("I build backend software in Python.");
  await page.locator(anchor("tab:profile-facts")).click();
  await expect(page.getByText("Pending review", { exact: true }).locator("xpath=following-sibling::*[1]")).toHaveText("2");
  await page.getByRole("button", { name: "Confirm: Builds backend software in Python" }).click();
  await expect(page.getByText("Confirmed facts", { exact: true }).locator("xpath=following-sibling::*[1]")).toHaveText("1");
  await expect(page.getByText("Pending review", { exact: true }).locator("xpath=following-sibling::*[1]")).toHaveText("1");
  await expect.poll(fit, { timeout: 30_000 }).toBeGreaterThan(fitBefore);
  await page.locator(anchor("tab:profile-context")).click();
  await expect(page.getByText("Builds backend software in Python").first()).toBeVisible();

  // 8. Chat in four modes (the panel stays open; one message per mode, one visible reply).
  await page.locator(anchor("stage:report")).click();
  await expect(page.locator(anchor("kpi:overall"))).toBeVisible();
  await page.locator(anchor("btn:open-chat")).click();
  const chat = page.getByRole("complementary", { name: "Chat" });
  const log = chat.getByRole("log", { name: "Conversation" });
  const ask = async (mode: string, message: string) => {
    await chat.locator(anchor(`tab:chat-mode-${mode}`)).click();
    await chat.locator(anchor("btn:chat-input")).fill(message);
    await chat.locator(anchor("btn:send-chat")).click();
  };
  await ask("chat", "What does the report say about the thesis?");
  await expect(log.getByText("Mock assistant reply", { exact: false })).toBeVisible({ timeout: 60_000 });
  await expect(chat.locator(anchor("btn:send-chat"))).toBeDisabled(); // empty box again, ready for the next turn

  await ask("agent", "How big is the market?"); // persona "Auto": the router picks one
  await expect(log.getByText("Mock market reply", { exact: false })).toBeVisible({ timeout: 60_000 });

  await ask("multi", "Where is this idea weakest?"); // personas "(auto)": the router picks several
  await expect(log.getByText("Mock customer reply", { exact: false })).toBeVisible({ timeout: 60_000 });
  await expect(log.getByText("Mock tech reply", { exact: false })).toBeVisible();

  await ask("nav", "Open settings and test the connection of my mock provider.");
  await expect(log.getByText("I will open Settings", { exact: false })).toBeVisible({ timeout: 60_000 });
  const steps = chat.getByRole("region", { name: "Navigator steps" });
  await expect(steps.getByText("Open Settings")).toBeVisible();
  await expect(steps.getByText("Test the provider connection")).toBeVisible();
  await expect(steps.getByText("done").first()).toBeVisible(); // read-only navigate step ran without asking
  const confirm = chat.getByRole("alertdialog");
  await expect(confirm).toBeVisible(); // the write step asks first
  await expect(page).toHaveURL(/\/settings(\?.*)?$/);
  await expect(page.getByText("Connection ok")).toHaveCount(0); // nothing was sent before Allow
  await confirm.locator(anchor("btn:chat-allow")).click();
  await expect(page.getByText("Connection ok")).toBeVisible();
  await expect(steps.getByText("done")).toHaveCount(2);
  await chat.locator(anchor("btn:close-chat")).click();

  // 9. Gate: the verdict is still Go (the answer added evidence and the re-score raised one score), so the report can be approved.
  await page.locator(anchor("stage:report")).click();
  await expect(page).toHaveURL(/\/report(\?.*)?$/);
  // the overall is whatever the engine now says for the new scores: one point up on one dimension can only raise it
  const overallNow = Number.parseFloat(/(\d+(?:\.\d+)?)\s*\/\s*10/.exec(await page.locator(anchor("kpi:overall")).innerText())?.[1] ?? "NaN");
  expect(overallNow).toBeGreaterThanOrEqual(7);
  await expect(page.getByRole("region", { name: "Decision" })).toHaveAttribute("data-verdict", "go");
  await expect(page.locator(anchor("verdict:gate"))).toContainText("Go");
  await expect(page.locator(anchor("btn:approve-prototype"))).toBeEnabled();
  await page.locator(anchor("btn:approve-prototype")).click();
  await page.getByRole("button", { name: "Approve and continue" }).click();
  await expect(page.getByText(/Already past due diligence \(stage: prototype\)/)).toBeVisible();

  // 10. Prototype -> Build plan -> Launch (each generation is a model call).
  await page.locator(anchor("stage:prototype")).click();
  await expect(page).toHaveURL(/\/prototype(\?.*)?$/);
  await page.locator(anchor("btn:generate-prototype")).click();
  await expect(page.getByText("Surplus listing").first()).toBeVisible({ timeout: 90_000 });
  await expect(page.getByText("Listings").first()).toBeVisible();
  await page.locator(anchor("btn:move-stage")).click();
  await expect(page.getByText("Stage: Build plan")).toBeVisible();

  await page.locator(anchor("stage:plan")).click();
  await expect(page).toHaveURL(/\/plan(\?.*)?$/);
  await page.locator(anchor("btn:generate-plan")).click();
  await expect(page.getByText("Pilot build").first()).toBeVisible({ timeout: 90_000 });
  await expect(page.getByText("React").first()).toBeVisible();
  await page.locator(anchor("btn:move-stage")).click();
  await expect(page.getByText("Stage: Launch")).toBeVisible();

  // 11. Export: zip and markdown bundle through the UI.
  await page.locator(anchor("stage:launch")).click();
  await expect(page).toHaveURL(/\/launch(\?.*)?$/);
  const files = page.getByRole("region", { name: "Bundle files" });
  await expect(files).toBeVisible();
  const paths = await files.locator(".st-title").allInnerTexts();
  expect(paths.length).toBeGreaterThan(0);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mye-e2e-dl-"));
  try {
    const download = async (a: string) => {
      const [d] = await Promise.all([page.waitForEvent("download"), page.locator(anchor(a)).click()]);
      const file = path.join(dir, d.suggestedFilename());
      await d.saveAs(file);
      return { name: d.suggestedFilename(), data: fs.readFileSync(file) };
    };
    const zip = await download("btn:export-zip");
    expect(zip.name).toBe(`${ideaId}-launch.zip`);
    expect(zip.data.length).toBeGreaterThan(100);
    expect(zip.data.subarray(0, 2).toString("latin1")).toBe("PK");
    const raw = zip.data.toString("latin1");
    for (const p of paths) expect(raw, `zip lists ${p}`).toContain(p); // entry names are stored uncompressed
    const md = await download("btn:export-markdown");
    expect(md.name).toBe(`${ideaId}-launch.md`);
    expect(md.data.length).toBeGreaterThan(0);
    expect(md.data.toString("utf8")).toContain(MOCK_THESIS);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
