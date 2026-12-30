#!/usr/bin/env node
// Dependency-free OpenAI-compatible mock model server for `smoke-local.mjs --settings` and the web e2e flow.
// Deterministic, keyed by what the request asks (tool names, system prompt): every analyst persona gets one valid
// propose_patch (finding with an explicit id + a scoring-model-2 setScore on each dimension it owns), the customer
// persona also asks one founder question, the committee runs engine_score assess first, and the one-shot calls
// (answer evaluation, prototype, build plan, profile extraction, chat router, navigator, chat reply) get fixed
// valid output. Requires `Authorization: Bearer <apiKey>`. Records auth header NAMES only.
import http from "node:http";
import { fileURLToPath } from "node:url";

const MODELS = ["mock-small", "mock-large"];

// Dimensions each persona owns (dimensions.yaml). Every owner researches (web_search, three fetch_source, three cite
// on the offline pages below), then files findings with explicit ids f-<persona>-<dimension> citing those three
// sources, and one setScore per dimension in the scoring-model-2 form (integer, rationale of at least 20 characters,
// evidenceIds, wouldChange). The founder, without fetch/cite tools, files three graph findings on node ids
// graph_query returns (estimates if the graph is empty). That is high
// confidence on every dimension, so a scripted run is a `go` at scoringModel 2 (all scores 7, gate 6.5).
// Keep in step with offline_scripts in services/agents/src/mye_agents/fakes.py.
// The agents process must run with MYE_FAKE_SEARCH=1 so that the example.test pages resolve.
const OWNS = {
  market: ["market"], customer: ["problem", "customer"], intel: ["competition"], compliance: ["regulatory"],
  tech: ["feasibility"], bizdev: ["gtm"], cfo: ["economics"], founder: ["founder"],
};
const MOCK_SCORE = 7;
const SOURCES = 3; // distinct cited sources per owner: the engine's threshold for high confidence
const setScore = (dimension, evidenceIds) => ({
  op: "setScore", dimension, score: MOCK_SCORE,
  rationale: `Synthetic mock rationale: the ${dimension} band criteria are met here.`,
  evidenceIds,
  wouldChange: `A cited source on ${dimension} would raise confidence in this example.`,
});
// Offline pages served by the agents' fake search/fetch (MYE_FAKE_SEARCH=1; OfflineSearch/OfflineFetcher in fakes.py).
const pageUrl = (persona, n) => `https://example.test/${persona}/${n}`;
const pageQuote = (persona, n) => `Synthetic offline page ${n} for ${persona}.`;
/** An owner's one patch: cited findings (three distinct fetched sources) or, without fetch/cite tools, three graph findings. */
function ownerPatch(persona, dims, citedIds, nodeIds = []) {
  const ops = [];
  for (const d of dims) {
    const ids = citedIds ? [`f-${persona}-${d}`] : [1, 2, 3].map((n) => `f-${persona}-${d}-${n}`);
    ids.forEach((id, i) => ops.push({
      op: "addFinding",
      finding: {
        id, persona, dimension: d, text: `Synthetic mock finding from the ${persona} persona.`,
        // without fetch/cite: graph findings on node ids graph_query returned; an empty graph leaves estimates
        grounding: citedIds ? { kind: "cited", sourceIds: citedIds }
          : nodeIds.length ? { kind: "graph", nodeIds: [nodeIds[i % nodeIds.length]] }
          : { kind: "estimate", method: "mock model" },
      },
    }));
    ops.push(setScore(d, ids));
  }
  return { reason: `mock ${persona}`, ops };
}
const PATCHES = {
  intake: {
    reason: "mock intake",
    ops: [
      { op: "setThesis", thesis: "A synthetic mock thesis for a generic example idea." },
      { op: "setAssumption", assumptionId: "A1", status: "open", text: "Synthetic mock assumption 1." },
      { op: "setAssumption", assumptionId: "A2", status: "open", text: "Synthetic mock assumption 2." },
    ],
  },
  // The investment committee files its verdict as a finding; a verdict persona that files nothing counts as failed.
  ic: {
    reason: "mock ic",
    ops: [{
      op: "addFinding",
      finding: {
        id: "f-ic-verdict", persona: "ic",
        text: "Synthetic mock verdict from the investment committee.",
        grounding: { kind: "estimate", method: "mock model" },
      },
    }],
  },
};
// One grilling question, from the customer persona (answered in the Q&A step of the e2e flow).
export const MOCK_QUESTION = {
  question: "Which buyers have you spoken to about assumption A1, and what did they say?",
  why: "Assumption A1 has the weakest evidence in the report.",
  dimension: "customer",
  dimensionKey: "customer", // customer owns problem and customer, so it must name one
  rubric: [
    "Names a concrete buyer segment",
    "Reports what they said, not what the founder hopes",
    "Includes a number such as interviews held",
    "States what would change the founder's mind",
  ],
};
export const MOCK_THESIS = PATCHES.intake.ops[0].thesis;
const ASKS = { customer: MOCK_QUESTION };

const PERSONA_HEADS = [
  [/Intake Strategist/i, "intake"], [/Market Analyst/i, "market"], [/Customer Voice/i, "customer"],
  [/Competitive Intel/i, "intel"], [/Compliance Analyst/i, "compliance"], [/Technical Architect/i, "tech"],
  [/Business Developer/i, "bizdev"], [/Financial Modeler/i, "cfo"], [/Founder Fit/i, "founder"],
  [/Red Team/i, "redteam"], [/Investment Committee/i, "ic"],
];

// Model replies for the one-shot structured calls (answer evaluator, stages, profile extraction, navigator).
const EVALUATION = {
  checks: [
    { passed: true, note: "Names the buyer segment." },
    { passed: true, note: "Reports what was said." },
    { passed: true, note: "Gives the interview count." },
    { passed: true, note: "States a falsifier." },
  ],
  verdict: "accepted",
  summary: "Mock evaluation: the answer resolves the concern.",
  findings: [{ text: "Founder reports buyer interviews supporting the customer pull.", dimension: "customer" }],
  assumptions: [{ id: "A1", status: "pass" }],
};
const PROTOTYPE = {
  summary: "A mock prototype that tests whether buyers will reserve surplus goods.",
  features: [
    { title: "Surplus listing", description: "Sellers post surplus goods with a pickup window.", priority: "must" },
    { title: "Nearby search", description: "Buyers see listings within walking distance.", priority: "should" },
  ],
  screens: [
    { name: "Listings", purpose: "Browse nearby surplus.", elements: ["map", "filter bar"] },
    { name: "Reserve", purpose: "Reserve an item.", elements: ["reserve button"] },
  ],
};
const PLAN = {
  phases: [
    { name: "Pilot build", goal: "Ship the listing and reserve flows.", weeks: 6, deliverables: ["Listing flow", "Reserve flow"] },
    { name: "Local pilot", goal: "Run a pilot with ten sellers.", weeks: 4, deliverables: ["Pilot report"] },
  ],
  stack: [{ layer: "Frontend", choice: "React", why: "Fast to build and widely known." }],
};
const EXTRACTION = {
  facts: [
    { ref: "f1", text: "Builds backend software in Python", nodeType: "Skill", confidence: "high", level: 3, capabilities: ["product_eng", "cloud"] },
    { ref: "f2", text: "Knows logistics and marketplace operations", nodeType: "Domain", confidence: "med", capabilities: ["ops"] },
  ],
  edges: [],
};
/** Default extraction. Notes with "<N> years of <X>" sentences yield one Skill fact per such sentence instead (a test can
 * state the same subject twice with different N, or one sentence twice, to raise a conflict or a duplicate question). */
function extractionReply(body) {
  const user = (body.messages ?? []).filter((m) => m.role === "user").map((m) => textOf(m.content)).join("\n");
  const sentences = user.split(/(?<=[.!?])\s+|\n+/).map((t) => t.trim()).filter((t) => YEARS_RX.test(t) && t.length <= 300 && !t.includes("<"));
  if (sentences.length === 0) return EXTRACTION;
  return { facts: sentences.slice(0, 8).map((text, i) => ({ ref: `f${i + 1}`, text: text.replace(/[.!?]+$/, ""), nodeType: "Skill", confidence: "high", level: 2 })), edges: [] };
}
const NAV = {
  message: "I will open Settings and test the mock provider connection.",
  steps: [
    { kind: "navigate", anchor: "tab:settings", label: "Open Settings", requiresConfirm: false },
    { kind: "click", anchor: "btn:test-connection:mock", label: "Test the provider connection", requiresConfirm: true },
  ],
};

// Guided idea intake (services/agents/src/mye_agents/idea_intake.py). Keyed on the first line of its system
// prompt (_SYSTEM there; keep both in step). The user message is one JSON document between the delimiters; the
// reply mirrors the agents' fake mode (fake_model_output) so the web E2E sees the same question sequence:
// ask problem, customer, payer, then stage, then wrap up with the other optional fields `unknown`.
const INTAKE_FIRST_LINE = /^You run the guided intake of a founder's startup idea/;
const INTAKE_OPEN = "<<<FOUNDER_INTAKE";
const INTAKE_CLOSE = "FOUNDER_INTAKE>>>";
const INTAKE_UNKNOWN_LABEL = "I don't know yet";
const INTAKE_QUESTIONS = {
  problem: ["What is the main problem you solve?", ["A slow, manual process", "No good option exists today", "Existing options cost too much"]],
  customer: ["Who has this problem most?", ["Small businesses", "Individual consumers", "Large companies"]],
  payer: ["Who pays for it?", ["The customer pays directly", "A business subscription", "A third-party sponsor"]],
  stage: ["How far along is it today?", ["Just an idea", "A working prototype", "Paying customers"]],
};
const INTAKE_FILLER = {
  solution: "An example solution sentence for the offline demo.",
  revenueModel: "An example revenue model sentence for the offline demo.",
  traction: "An example traction sentence for the offline demo.",
  differentiation: "An example differentiation sentence for the offline demo.",
  whyNow: "An example timing sentence for the offline demo.",
};
const INTAKE_REQUIRED = ["problem", "customer", "payer"];
const INTAKE_OPTIONAL = ["solution", "revenueModel", "stage", "traction", "differentiation", "whyNow"];

function intakeReply(body) {
  const user = (body.messages ?? []).filter((m) => m.role === "user").map((m) => textOf(m.content)).join("\n");
  const a = user.indexOf(INTAKE_OPEN);
  const b = user.indexOf(INTAKE_CLOSE, a + 1);
  let state = {};
  try { state = JSON.parse(user.slice(a + INTAKE_OPEN.length, b)); } catch { /* an unparsable state asks everything again */ }
  const brief = { ...(state.brief ?? {}) };
  for (const ex of state.exchanges ?? []) {
    if (![...INTAKE_REQUIRED, ...INTAKE_OPTIONAL].includes(ex.field) || brief[ex.field]) continue;
    const chosen = ex.selected ?? [];
    if (chosen.length === 1 && chosen[0] === INTAKE_UNKNOWN_LABEL) continue;
    const text = chosen.length ? chosen.join(", ") : (ex.text ?? "");
    if (text) brief[ex.field] = text.slice(0, 400);
  }
  const wanted = [...INTAKE_REQUIRED.filter((f) => !brief[f]), ...(brief.stage ? [] : ["stage"])];
  if (state.final || !wanted.length) {
    // final: the agents turn absent optional fields into `unknown`; otherwise fixed sentences (the model may not say unknown)
    if (!state.final) for (const f of INTAKE_OPTIONAL) brief[f] ??= INTAKE_FILLER[f];
    return { status: "ask", brief, scenario: {}, questions: [] };
  }
  const questions = wanted.slice(0, 3).map((f) => ({
    field: f, text: INTAKE_QUESTIONS[f][0], kind: "single", why: "It shapes the due diligence.",
    options: INTAKE_QUESTIONS[f][1].map((label) => ({ label, description: "" })),
  }));
  return { status: "ask", brief, scenario: {}, questions };
}

// Profile clarification (services/profile/src/mye_profile/review.py and questions.py: keep both in step). Keyed on the
// first line of each system prompt. Same result as the service's fake mode (MYE_FAKE_LLM=1) for the same input:
// review = one `conflict` per pair of facts that state a different number of years for the same subject
// ("<N> years of <X>", N a number or an English number word); answer mapping = update of the first fact.
const REVIEW_FIRST_LINE = /^You review a builder's professional profile facts for problems/;
const ANSWER_FIRST_LINE = /^You turn a builder's free-text answer into one correction of their profile facts/;
const REVIEW_OPEN = "<<<PROFILE_REVIEW", REVIEW_CLOSE = "PROFILE_REVIEW>>>";
const ANSWER_OPEN = "<<<PROFILE_ANSWER", ANSWER_CLOSE = "PROFILE_ANSWER>>>";
const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
  "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty"];
const YEARS_RX = new RegExp(`\\b(\\d{1,2}|${NUMBER_WORDS.join("|")})\\s+years?\\s+of\\s+([^.;,\\n]+)`, "i");
const VAGUE_RX = /\b(?:good (?:with|at)|some experience (?:with|in)|familiar with)\b/i;
const LEVEL_OPTIONS = [["Used it in paid work for two years or more", 3], ["Built a few projects with it", 2], ["Courses or self-study only", 1]];
const normKey = (t) => t.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const quoteText = (t, n) => (t.length <= n ? t : `${t.slice(0, n - 1)}…`);
const pairKey = (a, b) => [a, b].sort().join("|");

function yearsOf(text) {
  const m = YEARS_RX.exec(text);
  if (!m) return null;
  const n = m[1].toLowerCase();
  return [/^\d+$/.test(n) ? Number(n) : NUMBER_WORDS.indexOf(n), normKey(m[2])];
}

function payloadBetween(body, open, close) {
  const user = (body.messages ?? []).filter((m) => m.role === "user").map((m) => textOf(m.content)).join("\n");
  const a = user.indexOf(open);
  const b = user.indexOf(close, a + 1);
  try { return JSON.parse(user.slice(a + open.length, b)); } catch { return {}; }
}

function profileReviewReply(body) {
  const p = payloadBetween(body, REVIEW_OPEN, REVIEW_CLOSE);
  const facts = p.facts ?? [];
  const asked = new Set((p.alreadyAsked ?? []).map(([x, y]) => pairKey(x, y)));
  const questions = [];
  for (let j = 0; j < facts.length && questions.length < 6; j++) {
    const b = facts[j];
    const yb = b.new ? yearsOf(b.text) : null;
    if (!yb) continue;
    for (const a of facts.slice(0, j)) {
      const ya = yearsOf(a.text);
      if (!ya || ya[1] !== yb[1] || ya[0] === yb[0] || asked.has(pairKey(a.id, b.id))) continue;
      questions.push({
        kind: "conflict",
        text: "These two facts give a different number of years for the same subject. Which one is right?",
        why: "The durations do not match.",
        factIds: [a.id, b.id],
        allowOther: true,
        options: [
          { label: `Keep the first: "${quoteText(a.text, 60)}"`, action: { type: "keep", keep: [a.id] } },
          { label: `Keep the second: "${quoteText(b.text, 60)}"`, action: { type: "keep", keep: [b.id] } },
          { label: "Keep both", action: { type: "none" } },
        ],
      });
      asked.add(pairKey(a.id, b.id));
      if (questions.length >= 6) break;
    }
  }
  for (const f of facts) {
    if (questions.length >= 6) break;
    if (f.new && f.type === "Skill" && VAGUE_RX.test(f.text)) {
      questions.push({
        kind: "missing-detail",
        text: `How strong is this skill: "${quoteText(f.text, 60)}"?`,
        why: "The statement has no duration, level or result.",
        factIds: [f.id],
        allowOther: true,
        options: LEVEL_OPTIONS.map(([label, level]) => ({ label, action: { type: "update", factId: f.id, props: { level } } })),
      });
    }
  }
  return { questions };
}

function profileAnswerReply(body) {
  const p = payloadBetween(body, ANSWER_OPEN, ANSWER_CLOSE);
  return { action: { type: "update", factId: (p.facts ?? [])[0]?.id ?? "x", text: String(p.answer ?? "").slice(0, 300) } };
}

const textOf = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p?.text ?? "").join("") : "");
const systemOf = (body) => (body.messages ?? []).filter((m) => m.role === "system").map((m) => textOf(m.content)).join("\n");

function personaOf(body) {
  const head = systemOf(body).slice(0, 400);
  return PERSONA_HEADS.find(([rx]) => rx.test(head))?.[1];
}

const calls = (msgs, name) => msgs.filter((m) => m.role === "assistant").flatMap((m) => m.tool_calls ?? []).filter((c) => c.function?.name === name).length;
/** Source ids returned by cite so far, in call order. */
function citedIds(msgs) {
  const names = new Map(msgs.filter((m) => m.role === "assistant").flatMap((m) => m.tool_calls ?? []).map((c) => [c.id, c.function?.name]));
  return msgs.filter((m) => m.role === "tool" && names.get(m.tool_call_id) === "cite").flatMap((m) => {
    try { const id = JSON.parse(textOf(m.content)).sourceId; return Number.isInteger(id) ? [id] : []; } catch { return []; }
  });
}
/** Node ids in graph_query's result (the agents check graph groundings against the builder graph). */
function graphNodeIds(msgs) {
  const names = new Map(msgs.filter((m) => m.role === "assistant").flatMap((m) => m.tool_calls ?? []).map((c) => [c.id, c.function?.name]));
  return msgs.filter((m) => m.role === "tool" && names.get(m.tool_call_id) === "graph_query").flatMap((m) => {
    try { return (JSON.parse(textOf(m.content)).nodes ?? []).map((n) => n.id).filter((id) => typeof id === "string"); } catch { return []; }
  });
}
const called = (msgs, name) => msgs.some((m) => m.role === "assistant" && (m.tool_calls ?? []).some((c) => c.function?.name === name));

// Re-score after a founder answer (services/agents/src/mye_agents/rescore.py and rescore_step in fakes.py: keep in
// step). Keyed on the first line of the rescore instruction (it follows the persona prompt in the system message);
// the labelled header lines of the user message carry the dimension, the current score and the findings the answers
// added. Read the report, then adjustScore +1 citing the answer's finding; "Unchanged" at score 10 or with no finding.
const RESCORE_FIRST_LINE = /^## Re-score one dimension after founder answers$/m;
function rescoreReply(msgs) {
  const user = msgs.filter((m) => m.role === "user").map((m) => textOf(m.content)).join("\n");
  const dim = /^Dimension: ([a-z_]+)/m.exec(user)?.[1];
  const score = Number(/^Current score: (\d+(?:\.\d+)?)/m.exec(user)?.[1] ?? NaN);
  const listed = /^Findings added by the answers: (.*)$/m.exec(user)?.[1] ?? "";
  const found = listed.includes("(none)") ? [] : listed.match(/[A-Za-z0-9_.:-]+/g) ?? [];
  if (!called(msgs, "report_read")) return { call: { name: "report_read", args: { section: "dimensions" } } };
  if (called(msgs, "propose_patch")) return { text: "Re-score summary: mock run complete." };
  if (!dim || Number.isNaN(score) || score >= 10 || found.length === 0) return { text: "Unchanged: the answer does not move this score in the mock." };
  // Test hook keyed on the founder's answer text: "[mock:rescore-unchanged]" proposes nothing.
  if (user.includes("[mock:rescore-unchanged]")) return { text: "Unchanged: the mock keeps the score." };
  return { call: { name: "propose_patch", args: {
    reason: `Founder answer on ${dim}`,
    ops: [{
      op: "adjustScore", dimension: dim, delta: 1,
      rationale: `Synthetic mock rationale: the answer supports a point more on ${dim}.`,
      evidenceIds: [found[0]],
      wouldChange: `A cited source on ${dim} would raise confidence in this example.`,
    }],
  } } };
}

/** Decide the reply: { text } or { call: {name, args} }, keyed by tool names and system prompt, never by order of arrival. */
function decide(body) {
  const tools = (body.tools ?? []).map((t) => t.function?.name);
  const msgs = body.messages ?? [];
  const sys = systemOf(body);
  if (tools.includes("submit_evaluation")) {
    // Test hooks keyed on the founder's answer text: "[mock:reject]" gives a rejected verdict (no finding, no re-score).
    const said = msgs.map((m) => textOf(m.content)).join("\n");
    if (said.includes("[mock:reject]")) {
      return { call: { name: "submit_evaluation", args: { checks: EVALUATION.checks.map((c) => ({ ...c, passed: false })), verdict: "rejected", summary: "Mock evaluation: the answer does not resolve the concern." } } };
    }
    // "[mock:partial]": three checks pass and the last fails, so the question can be answered again.
    if (said.includes("[mock:partial]")) {
      return { call: { name: "submit_evaluation", args: { ...EVALUATION, checks: EVALUATION.checks.map((c, i) => (i === 3 ? { passed: false, note: "Does not state a falsifier." } : c)), verdict: "partial", summary: "Mock evaluation: the answer helps but leaves a gap." } } };
    }
    return { call: { name: "submit_evaluation", args: EVALUATION } };
  }
  if (tools.includes("submit_prototype")) return { call: { name: "submit_prototype", args: PROTOTYPE } };
  if (tools.includes("submit_plan")) return { call: { name: "submit_plan", args: PLAN } };
  if (INTAKE_FIRST_LINE.test(sys)) return { text: JSON.stringify(intakeReply(body)) };
  if (REVIEW_FIRST_LINE.test(sys)) return { text: JSON.stringify(profileReviewReply(body)) };
  if (ANSWER_FIRST_LINE.test(sys)) return { text: JSON.stringify(profileAnswerReply(body)) };
  if (/^You turn a builder's notes into a small graph/.test(sys)) return { text: JSON.stringify(extractionReply(body)) };
  if (/^You route a founder's question/.test(sys)) return { text: "market, customer, tech" };
  if (/You are the navigator of the myencubetore web app/.test(sys)) return { text: JSON.stringify(NAV) };
  if (/^You are the assistant of myencubetore/.test(sys)) return { text: "Mock assistant reply: the report digest is available and I can answer from it." };
  if (RESCORE_FIRST_LINE.test(sys)) return rescoreReply(msgs);
  const persona = personaOf(body);
  if (persona && sys.includes("## Chat mode")) return { text: `Mock ${persona} reply: here is a short answer from this persona.` };
  if (persona) {
    if (persona === "ic" && tools.includes("engine_score") && !called(msgs, "engine_score")) return { call: { name: "engine_score", args: { op: "assess" } } };
    if (ASKS[persona] && tools.includes("ask_founder") && !called(msgs, "ask_founder")) return { call: { name: "ask_founder", args: ASKS[persona] } };
    if (OWNS[persona] && tools.includes("propose_patch") && !called(msgs, "propose_patch")) {
      // research first, one call per turn: search, three fetches, three cites; then file (founder has no fetch/cite)
      const canCite = tools.includes("fetch_source") && tools.includes("cite");
      if (canCite) {
        if (tools.includes("web_search") && calls(msgs, "web_search") === 0) return { call: { name: "web_search", args: { query: `${persona} evidence` } } };
        const fetched = calls(msgs, "fetch_source");
        if (fetched < SOURCES) return { call: { name: "fetch_source", args: { url: pageUrl(persona, fetched + 1) } } };
        const cited = calls(msgs, "cite");
        if (cited < SOURCES) {
          const n = cited + 1;
          return { call: { name: "cite", args: { url: pageUrl(persona, n), title: `Offline page ${n}`, publisher: "Offline fixture", kind: "industry-data", quote: pageQuote(persona, n) } } };
        }
      }
      if (!canCite && tools.includes("graph_query") && !called(msgs, "graph_query")) return { call: { name: "graph_query", args: { kind: "graph" } } };
      return { call: { name: "propose_patch", args: ownerPatch(persona, OWNS[persona], canCite ? citedIds(msgs) : null, canCite ? [] : graphNodeIds(msgs)) } };
    }
    if (PATCHES[persona] && tools.includes("propose_patch") && !called(msgs, "propose_patch")) return { call: { name: "propose_patch", args: PATCHES[persona] } };
    return { text: `${persona} summary: mock run complete.` };
  }
  if (tools.includes("ping") && !msgs.some((m) => m.role === "tool")) return { call: { name: "ping", args: {} } };
  return { text: "ok" };
}

const sse = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

export async function startMockLlm({ apiKey = "sk-test-0000000000000000" } = {}) {
  const stats = {
    requests: {}, // "METHOD /path" -> count
    authHeaderNames: [], // names only, never values
    chatCalls: 0,
    chatCallsWithBearer: 0,
    unauthorized: 0,
    chatStreams: 0,
    toolCalls: 0,
  };
  const seenNames = new Set();
  const server = http.createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0];
    const k = `${req.method} ${path}`;
    stats.requests[k] = (stats.requests[k] ?? 0) + 1;
    for (const n of Object.keys(req.headers)) {
      if (/auth|key|token/i.test(n) && !seenNames.has(n)) { seenNames.add(n); stats.authHeaderNames.push(n); }
    }
    const chat = req.method === "POST" && path === "/v1/chat/completions";
    if (chat) stats.chatCalls++;
    const ok = req.headers.authorization === `Bearer ${apiKey}`;
    if (!ok) {
      stats.unauthorized++;
      req.resume();
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "invalid api key", type: "invalid_request_error", code: "invalid_api_key" } }));
      return;
    }
    if (chat) stats.chatCallsWithBearer++;
    if (req.method === "GET" && path === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: MODELS.map((id) => ({ id, object: "model", owned_by: "mock" })) }));
      return;
    }
    if (!chat) {
      req.resume();
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "not found", type: "invalid_request_error" } }));
      return;
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "bad json" } }));
        return;
      }
      // Test hook: "[mock:slow]" in the founder's answer holds each re-score model reply for a few seconds (a run that stays `running`).
      const slow = JSON.stringify(body.messages ?? []).includes("[mock:slow]") && RESCORE_FIRST_LINE.test(systemOf(body));
      // "[mock:hang]" holds it past the 100 s persona deadline (the run must end as a timeout).
      const hang = JSON.stringify(body.messages ?? []).includes("[mock:hang]") && RESCORE_FIRST_LINE.test(systemOf(body));
      setTimeout(() => reply(body, res), hang ? 115_000 : slow ? 3000 : 0);
    });
    const reply = (body, res) => {
      // "[mock:rescore-fail]": the model call of a re-score is refused (HTTP 400), so the run ends failed with a provider note.
      if (JSON.stringify(body.messages ?? []).includes("[mock:rescore-fail]") && RESCORE_FIRST_LINE.test(systemOf(body))) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "mock: refused", type: "invalid_request_error" } }));
        return;
      }
      const d = decide(body);
      if (d.call) stats.toolCalls++;
      const model = body.model ?? MODELS[0];
      const inTok = Math.max(1, Math.ceil(JSON.stringify(body.messages ?? []).length / 4));
      const outTok = d.call ? 20 : 8;
      const usage = { prompt_tokens: inTok, completion_tokens: outTok, total_tokens: inTok + outTok };
      const base = { id: "chatcmpl-mock", object: "chat.completion.chunk", created: 0, model };
      const finish = d.call ? "tool_calls" : "stop";
      if (body.stream) {
        stats.chatStreams++;
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        if (d.call) {
          sse(res, { ...base, choices: [{ index: 0, delta: { role: "assistant", content: null, tool_calls: [{ index: 0, id: `call_${stats.toolCalls}`, type: "function", function: { name: d.call.name, arguments: "" } }] }, finish_reason: null }] });
          const args = JSON.stringify(d.call.args);
          const mid = Math.floor(args.length / 2);
          for (const part of [args.slice(0, mid), args.slice(mid)]) {
            sse(res, { ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: part } }] }, finish_reason: null }] });
          }
        } else {
          sse(res, { ...base, choices: [{ index: 0, delta: { role: "assistant", content: d.text }, finish_reason: null }] });
        }
        sse(res, { ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }] });
        if (body.stream_options?.include_usage) sse(res, { ...base, choices: [], usage });
        res.end("data: [DONE]\n\n");
        return;
      }
      const message = d.call
        ? { role: "assistant", content: null, tool_calls: [{ id: `call_${stats.toolCalls}`, type: "function", function: { name: d.call.name, arguments: JSON.stringify(d.call.args) } }] }
        : { role: "assistant", content: d.text };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "chatcmpl-mock", object: "chat.completion", created: 0, model, choices: [{ index: 0, message, finish_reason: finish }], usage }));
    };
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    stats,
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); }),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const m = await startMockLlm();
  console.log(`mock-llm listening on ${m.url} (expects Bearer sk-test-0000000000000000)`);
}
