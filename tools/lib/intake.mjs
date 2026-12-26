// Drives the guided idea intake to a ready brief with default answers (smoke and perf scripts).
const MAX_ROUNDS = 8;
const FALLBACK_TEXT = "Independent cargo-bike couriers who deliver small parcels inside the city centre.";

/** Default answer for one pending question. */
export function defaultAnswer(question) {
  if (question.kind === "country") return { questionId: question.id, selected: ["US"] };
  if (question.kind === "text") return { questionId: question.id, text: FALLBACK_TEXT };
  const first = question.options?.[0]?.value;
  return first ? { questionId: question.id, selected: [first] } : { questionId: question.id, text: FALLBACK_TEXT };
}

async function post(base, ideaId, body, headers) {
  const res = await fetch(`${base}/v1/ideas/${ideaId}/intake`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`intake: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

/**
 * Starts the intake of `ideaId` and answers every pending question until the status is `ready`.
 * `answer(question)` may override the default answer. Throws after 8 rounds or on an unclear idea that stays unclear.
 */
export async function completeIntake(base, ideaId, { headers = {}, answer = defaultAnswer } = {}) {
  let state = await post(base, ideaId, {}, headers);
  for (let round = 0; state.status === "ask" || state.status === "unclear"; round++) {
    if (round >= MAX_ROUNDS) throw new Error(`intake of ${ideaId} not ready after ${MAX_ROUNDS} rounds (status ${state.status})`);
    const pending = state.exchanges.filter((e) => e.answer === undefined).map((e) => answer(e.question));
    if (pending.length === 0) throw new Error(`intake of ${ideaId} is ${state.status} but has no pending question`);
    state = await post(base, ideaId, { answers: pending }, headers);
  }
  if (state.status !== "ready") throw new Error(`intake of ${ideaId} ended with status ${state.status}`);
  return state;
}
