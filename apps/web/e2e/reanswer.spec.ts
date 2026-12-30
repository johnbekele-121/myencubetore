import { expect, test, type APIResponse, type Page } from "@playwright/test";
// @ts-expect-error plain ESM helpers without type declarations
import { MOCK_QUESTION } from "../../../tools/mock-llm.mjs";

const TEST_KEY = "sk-test-0000000000000000";

test.skip(!process.env.MYE_E2E, "set MYE_E2E=1 to run the browser end-to-end tests");
test.use({ baseURL: process.env.MYE_E2E_BASE_URL });

// Made-up text. "[mock:partial]" makes the mock evaluator fail one of the four checks (tools/mock-llm.mjs).
const IDEA = "A generic example service that lends out spare catering equipment.";
const PARTIAL_ANSWER =
  "[mock:partial] I interviewed twelve local caterers; nine said they would borrow equipment monthly.";
const SECOND_ANSWER =
  "I interviewed twelve local caterers; nine said yes, three said no, and under six yes answers would change my mind.";

type Question = {
  id: string;
  status: string;
  answer?: { verdict?: { verdict: string } };
  rescore?: { status: string; runId?: string };
};
type Version = { version: number; author: string };

const json = async <T>(r: APIResponse, what: string): Promise<T> => {
  expect(r.ok(), `${what}: HTTP ${r.status()}`).toBe(true);
  return (await r.json()) as T;
};

/** Configures the mock provider (if no earlier spec did) and runs one idea to a full report, through the API. */
async function seedReport(page: Page): Promise<string> {
  const mockUrl = process.env.MYE_E2E_MOCK_URL;
  expect(mockUrl, "global setup did not start the mock model server").toBeTruthy();
  const headers = { origin: process.env.MYE_E2E_BASE_URL ?? "" };
  const post = async <T>(url: string, data: unknown) =>
    json<T>(await page.request.post(url, { headers, data }), url);
  const put = async (url: string, data: unknown) => json(await page.request.put(url, { headers, data }), url);

  // 409 means an earlier spec already added the same mock provider to this shared platform.
  const prov = await page.request.post("/v1/settings/providers", {
    headers,
    data: { id: "mock", name: "Mock", protocol: "openai", baseUrl: `${mockUrl}/v1`, apiKey: TEST_KEY },
  });
  if (prov.status() !== 409) await json(prov, "provider");
  const route = { providerId: "mock", model: "mock-small", fallbacks: [] };
  await put("/v1/settings/tiers", { fast: route, standard: route, deep: route });
  await put("/v1/settings/search", { backend: "off" });

  type Intake = {
    status: string;
    exchanges: { question: { id: string; kind: string; options: { value: string }[] }; answer?: unknown }[];
  };
  const { id } = await post<{ id: string }>("/v1/ideas", { raw: IDEA });
  let intake = await post<Intake>(`/v1/ideas/${id}/intake`, {});
  for (let turn = 0; turn < 8 && intake.status !== "ready"; turn++) {
    const answers = intake.exchanges
      .filter((x) => !x.answer)
      .map(({ question: q }) =>
        q.kind === "country"
          ? { questionId: q.id, selected: ["GB"] }
          : q.options.length
            ? { questionId: q.id, selected: [q.options[0]?.value] }
            : { questionId: q.id, text: "A short example answer" },
      );
    intake = await post<Intake>(`/v1/ideas/${id}/intake`, answers.length ? { answers } : {});
  }
  expect(intake.status, "the brief should be ready").toBe("ready");
  const run = await post<{ runId: string }>("/v1/runs", { ideaId: id });
  await expect
    .poll(
      async () =>
        (await json<{ state: string }>(await page.request.get(`/v1/runs/${run.runId}`), "run")).state,
      { timeout: 120_000, intervals: [1000] },
    )
    .not.toBe("running");
  return id;
}

test("answer again: a question with a settled score re-check takes a second answer and is re-checked again", async ({
  page,
}) => {
  const ideaId = await seedReport(page);
  const get = async <T>(url: string) => json<T>(await page.request.get(url), url);
  const question = async (): Promise<Question> => {
    const { questions } = await get<{ questions: Question[] }>(`/v1/ideas/${ideaId}/questions`);
    expect(questions, "the customer persona asks one question").toHaveLength(1);
    return questions[0]!;
  };
  const versions = () => get<Version[]>(`/v1/reports/${ideaId}/versions`);
  const scores = async () =>
    (
      await get<{ report: { dimensions: { key: string; score: number }[] } }>(
        `/v1/reports/${ideaId}/versions/latest`,
      )
    ).report.dimensions;
  const customerScore = async () => (await scores()).find((d) => d.key === "customer")?.score;

  await page.goto(`/ideas/${ideaId}/qa`);
  const card = page.getByRole("region", { name: "Question detail" });
  const recheck = card.getByRole("status", { name: "Score re-check" });
  await expect(card.getByRole("heading", { name: MOCK_QUESTION.question })).toBeVisible();
  expect(await customerScore()).toBe(7);

  /** Types into the answer box, submits, and returns the answer request's status and body. */
  const answer = async (label: "Your answer" | "Answer again", text: string) => {
    await card.getByLabel(label).fill(text);
    const waiting = page.waitForResponse(
      (r) => r.request().method() === "POST" && new URL(r.url()).pathname === `/v1/ideas/${ideaId}/answers`,
      { timeout: 60_000 },
    );
    await card.getByRole("button", { name: "Submit answer" }).click();
    const res = await waiting;
    return {
      status: res.status(),
      body: (await res.json()) as { version?: number; verdict?: { verdict: string }; error?: string },
    };
  };

  // 1. A partial answer leaves the question answerable, with a finished re-check stored on it.
  const first = await answer("Your answer", PARTIAL_ANSWER);
  expect(first.status, JSON.stringify(first.body)).toBe(200);
  await expect(card.getByText("Verdict: partial")).toBeVisible();
  await expect(card.getByRole("list", { name: "Checks" }).getByText("Pass")).toHaveCount(3);
  await expect(card.getByRole("list", { name: "Checks" }).getByText("Fail")).toHaveCount(1);
  await expect(recheck).toContainText("Customer pull moved from 7 to 8", { timeout: 60_000 });
  await expect(recheck).toHaveAttribute("data-status", "done");
  const afterFirst = await question();
  expect(afterFirst).toMatchObject({ status: "answered", rescore: { status: "done" } });
  expect(await customerScore()).toBe(8);
  const before = await versions();

  // 2. The same question again, now with that re-check state on it (this failed with 502 before #64).
  const second = await answer("Answer again", SECOND_ANSWER);
  expect(second.status, JSON.stringify(second.body)).toBe(200);
  expect(second.body.verdict?.verdict).toBe("accepted");
  await expect(card.getByText("Verdict: accepted")).toBeVisible();
  await expect(card.getByRole("list", { name: "Checks" }).getByText("Pass")).toHaveCount(4);

  // A second re-check, not the first one still on screen: a new run that moves the score on from 8.
  await expect(recheck).toContainText("Customer pull moved from 8 to 9", { timeout: 60_000 });
  await expect(recheck).toHaveAttribute("data-status", "done");
  const afterSecond = await question();
  expect(afterSecond).toMatchObject({
    status: "accepted",
    answer: { verdict: { verdict: "accepted" } },
    rescore: { status: "done" },
  });
  expect(afterSecond.rescore?.runId).not.toBe(afterFirst.rescore?.runId);
  expect(await customerScore()).toBe(9);
  expect((await scores()).filter((d) => d.score === 7)).toHaveLength(8); // only that one moved

  // The history gained the answer's findings and then the re-scored report, both written by the persona.
  const added = (await versions()).slice(before.length);
  const answered = second.body.version ?? Number.NaN;
  expect(added.map((v) => [v.version, v.author])).toEqual([
    [answered, "persona:customer"],
    [answered + 1, "persona:customer"],
  ]);
  await expect(recheck.getByRole("link", { name: `See what changed in v${answered + 1}` })).toBeVisible();
});
