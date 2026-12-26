// Synthetic, generic fixtures. Obviously fake: no real people, companies, ideas or credentials.
import type { Assumption, Dimension, Finding, PersonaId, Report, RunEvent, RunStatus, Source } from "@mye/contracts";
import type { Idea, IntakeExchange, IntakeQuestion, IntakeState, PersonaCard, ReportDiff, SettingsView, StoredVersion, VersionSummary } from "../api/client";

export const FIXTURE_IDEA_ID = "example-tool-library";
export const FIXTURE_RUN_ID = "run-example-0001";
export const FIXTURE_RAW = "Example idea: shared tool library for apartment buildings";

export const makeIdea = (over: Partial<Idea> = {}): Idea => ({
  id: FIXTURE_IDEA_ID,
  userId: "local",
  raw: FIXTURE_RAW,
  stage: "dd",
  currentVersion: 2,
  createdAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

export const BRIEF_RAW = "Cargo-bike rental for city couriers";

/** A choice question as the intake API returns it (made-up wording). */
export const makeQuestion = (over: Partial<IntakeQuestion> = {}): IntakeQuestion => ({
  id: "q3",
  field: "problem",
  text: "Which problem hurts most?",
  kind: "single",
  options: [
    { value: "o1", label: "Parking is slow", description: "Couriers lose time looking for a place to stop" },
    { value: "o2", label: "Vans are costly" },
    { value: "o3", label: "Batteries run out" },
  ],
  allowOther: true,
  why: "It decides what the first version has to fix.",
  ...over,
});

export const makeExchange = (question: Partial<IntakeQuestion> = {}, answer?: IntakeExchange["answer"]): IntakeExchange => ({ question: makeQuestion(question), ...(answer ? { answer } : {}) });

export const MARKET_Q = makeQuestion({ id: "q1", field: "market", text: "Where will you launch first?", kind: "country", options: [{ value: "GB", label: "United Kingdom" }, { value: "US", label: "United States" }], allowOther: false });
export const FUNDING_Q = makeQuestion({ id: "q2", field: "funding", text: "How will you fund it?", kind: "single", options: [{ value: "bootstrapped", label: "Bootstrapped" }, { value: "angel", label: "Angel" }, { value: "vc", label: "Venture capital" }, { value: "grant", label: "Grant" }], allowOther: false });

export const makeIntake = (over: Partial<IntakeState> = {}): IntakeState => ({
  ideaId: FIXTURE_IDEA_ID,
  status: "ask",
  brief: {},
  scenario: {},
  missing: ["market", "funding", "problem", "customer", "payer"],
  exchanges: [makeExchange()],
  asked: 1,
  maxQuestions: 8,
  ...over,
});

/** The 9 report dimensions with owners (scores are plain fixture numbers; the client never computes them). */
export const DIMENSION_DEFS: { key: string; label: string; owner: PersonaId; weight: number }[] = [
  { key: "market", label: "Market size", owner: "market", weight: 1 },
  { key: "problem", label: "Problem severity", owner: "customer", weight: 1.25 },
  { key: "competition", label: "Competition", owner: "intel", weight: 1 },
  { key: "customer", label: "Customer pull", owner: "customer", weight: 1.25 },
  { key: "feasibility", label: "Feasibility", owner: "tech", weight: 1 },
  { key: "regulatory", label: "Regulatory risk", owner: "compliance", weight: 1 },
  { key: "economics", label: "Unit economics", owner: "cfo", weight: 1.25 },
  { key: "gtm", label: "Go-to-market", owner: "bizdev", weight: 1 },
  { key: "founder", label: "Founder fit", owner: "founder", weight: 0.75 },
];

const SCORES = [7.2, 6.8, 5.9, 6.6, 7.4, 4.8, 6.1, 5.5, 6.9];

export const makeDimensions = (scores: number[] = SCORES): Dimension[] =>
  DIMENSION_DEFS.map((d, i) => ({ key: d.key, label: d.label, weight: d.weight, owner: d.owner, score: scores[i] ?? 6 }));

export const makeSource = (id: number, over: Partial<Source> = {}): Source => ({
  id,
  title: `Example source ${id}`,
  publisher: "Example Publisher",
  kind: "industry-data",
  url: `https://example.com/sources/${id}`,
  quote: "Example passage that supports the claim.",
  retrievedAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

/** One finding per grounding kind. */
export const makeFindings = (): Finding[] => [
  { id: "finding:market:0", persona: "market", dimension: "market", text: "Example finding with a cited source.", grounding: { kind: "cited", sourceIds: [1] } },
  { id: "finding:founder:0", persona: "founder", dimension: "founder", text: "Example finding tied to a profile node.", grounding: { kind: "graph", nodeIds: ["node-example-1"] }, founderInput: true },
  { id: "finding:cfo:0", persona: "cfo", dimension: "economics", text: "Example finding that is an estimate.", grounding: { kind: "estimate", method: "Example back-of-envelope method" }, markets: ["US"] },
];

export const makeAssumptions = (): Assumption[] => [
  { id: "A1", text: "Example assumption that is still open", status: "open" },
  { id: "A2", text: "Example assumption that passed", status: "pass", testedBy: ["market"] },
  { id: "A3", text: "Example assumption that failed", status: "fail", testedBy: ["compliance"] },
];

export const makeReport = (over: Partial<Report> = {}): Report => ({
  ideaId: FIXTURE_IDEA_ID,
  version: 2,
  scenario: { market: "US", funding: "bootstrapped" },
  thesis: "Example thesis: neighbours share rarely used tools instead of each buying their own.",
  dimensions: makeDimensions(),
  findings: makeFindings(),
  assumptions: makeAssumptions(),
  sources: [makeSource(1), makeSource(2, { kind: "statute", publisher: "Example Legislature" })],
  gate: 6.5,
  createdAt: "2026-01-02T00:00:00.000Z",
  ...over,
});

export const makeVersions = (): VersionSummary[] => [
  { version: 1, author: "system:pipeline", reason: "Initial report", overall: 6.1, verdict: "needs-evidence", confidence: "low", createdAt: "2026-01-01T00:00:00.000Z" },
  { version: 2, author: "founder:local", reason: "Example reason: marked an assumption as passed", overall: 6.3, verdict: "conditional", confidence: "medium", createdAt: "2026-01-02T00:00:00.000Z" },
];

export const makeStoredVersion = (over: Partial<StoredVersion> = {}): StoredVersion => ({
  report: makeReport(),
  summary: makeVersions()[1] as VersionSummary,
  ...over,
});

export const makeReportDiff = (over: Partial<ReportDiff> = {}): ReportDiff => ({
  ideaId: FIXTURE_IDEA_ID,
  from: 1,
  to: 2,
  overall: { before: 6.1, after: 6.3 },
  scores: [{ key: "regulatory", label: "Regulatory risk", before: 4.5, after: 4.8 }],
  findingsAdded: [makeFindings()[0] as Finding],
  findingsRemoved: [],
  assumptionsAdded: [],
  assumptionsRemoved: [],
  assumptionsChanged: [],
  sourcesAdded: [],
  thesisChanged: false,
  ...over,
});

export const makePersonaCards = (): PersonaCard[] => [
  { id: "intake", name: "Intake Analyst", initials: "IA", color: "#3b6ea5", wave: 0, tier: "fast", owns: [], reads: [], mandate: "Example mandate: structure the raw idea." },
  { id: "market", name: "Market Analyst", initials: "MA", color: "#2f7d5b", wave: 1, tier: "standard", owns: ["market"], reads: [], mandate: "Example mandate: size the market." },
  { id: "customer", name: "Customer Researcher", initials: "CR", color: "#9b5de5", wave: 1, tier: "standard", owns: ["problem", "customer"], reads: [], mandate: "Example mandate: test the problem." },
  { id: "compliance", name: "Compliance Counsel", initials: "CC", color: "#b5651d", wave: 2, tier: "deep", owns: ["regulatory"], reads: [], mandate: "Example mandate: regulatory exposure." },
  { id: "ic", name: "Investment Committee", initials: "IC", color: "#444444", wave: 4, tier: "deep", owns: [], reads: [], mandate: "Example mandate: final verdict." },
];

export const makeRunStatus = (over: Partial<RunStatus> = {}): RunStatus => ({
  runId: FIXTURE_RUN_ID,
  ideaId: FIXTURE_IDEA_ID,
  state: "done",
  startedAt: "2026-01-01T00:00:00.000Z",
  endedAt: "2026-01-01T00:01:00.000Z",
  version: 1,
  tokensIn: 1200,
  tokensOut: 800,
  costUsd: 0.02,
  costKnown: true,
  ...over,
});

/** A complete, in-order run: two personas (one tool call each), a patch, a version and a clean finish. */
export function makeRunEvents(runId: string = FIXTURE_RUN_ID, opts: { fail?: boolean } = {}): RunEvent[] {
  const base = (seq: number) => ({ runId, seq, ts: `2026-01-01T00:00:${String(seq).padStart(2, "0")}.000Z` });
  const ev = (seq: number, rest: Record<string, unknown>) => ({ ...base(seq), ...rest }) as RunEvent;
  const events: RunEvent[] = [
    ev(0, { type: "run.started", mode: "pipeline", agents: ["market", "compliance"] }),
    ev(1, { type: "agent.started", agentId: "market" }),
    ev(2, { type: "tool.call", agentId: "market", callId: "c1", tool: "web_search", summary: "example query" }),
    ev(3, { type: "tool.result", agentId: "market", callId: "c1", ok: true, ms: 120 }),
    ev(4, { type: "text.delta", agentId: "market", text: "Example streamed " }),
    ev(5, { type: "text.delta", agentId: "market", text: "text." }),
    ev(6, { type: "agent.done", agentId: "market", durationMs: 900, ok: true }),
    ev(7, { type: "agent.started", agentId: "compliance" }),
    ev(8, { type: "tool.call", agentId: "compliance", callId: "c2", tool: "fetch_source", summary: "example fetch" }),
    ev(9, { type: "tool.result", agentId: "compliance", callId: "c2", ok: !opts.fail, ms: 80 }),
    opts.fail
      ? ev(10, { type: "agent.done", agentId: "compliance", durationMs: 300, ok: false, error: "example failure" })
      : ev(10, { type: "agent.done", agentId: "compliance", durationMs: 700, ok: true }),
    ev(11, {
      type: "run.done",
      tokensIn: 1200,
      tokensOut: 800,
      costUsd: 0.02,
      costKnown: true,
      ...(opts.fail ? { failed: ["compliance"] } : {}),
    }),
  ];
  return events;
}

/** One saved provider with a masked key (hasKey + last4 only, as the API returns). */
export const makeSettingsView = (over: Partial<SettingsView> = {}): SettingsView => {
  const route = { providerId: "example-provider", model: "example-model", fallbacks: [] as [] };
  return {
    providers: [
      {
        id: "example-provider",
        name: "Example provider",
        protocol: "openai",
        baseUrl: "https://llm.example.com/v1",
        hasKey: true,
        keyLast4: "0000",
        models: [{ id: "example-model", label: "Example model", tools: "native", streaming: true, priceIn: 1, priceOut: 2 }],
        toolMode: "auto",
        origin: "saved",
        status: { ok: true, checkedAt: "2026-01-01T00:00:00.000Z" },
      },
    ],
    tiers: { fast: route, standard: route, deep: route },
    limits: { maxConcurrency: 2, dailyTokenBudget: 0, maxRuns: 5 },
    search: { backend: "off", hasKey: false },
    source: { providers: "saved", tiers: "saved", limits: "default", search: "default" },
    ...over,
  };
};
