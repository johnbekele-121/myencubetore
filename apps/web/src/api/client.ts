// Typed fetch client for the Node API (same origin; Vite proxies /v1 in dev). One function per endpoint.
// Never logs request bodies or headers: settings calls carry API keys.
import type {
  AnswerVerdict,
  Limits,
  PersonaId,
  Provider,
  ProviderTestResult,
  ProviderWrite,
  Question,
  QuestionList,
  Report,
  ReportDiff,
  ReportPatch,
  RunStartRequest,
  RunStartResponse,
  RunStatus,
  Finding,
  Search,
  SearchWrite,
  TierMap,
} from "@mye/contracts";

export type { ReportDiff };

/** POST /v1/ideas/:id/answers response. */
export interface AnswerResult {
  verdict: AnswerVerdict;
  question: Question;
  version?: number;
  patchError?: string;
}

/* ---------- shapes the API returns that contracts do not (yet) generate ---------- */

export type Stage = "dd" | "prototype" | "plan" | "launch";

export interface Idea {
  id: string;
  raw: string;
  stage: Stage;
  /** 0 until the pipeline wrote version 1. */
  currentVersion: number;
  createdAt: string;
}

export interface VersionSummary {
  version: number;
  /** `<kind>:<id>`, e.g. `founder:local` or `system:pipeline`. */
  author: string;
  reason: string;
  /** Engine-computed overall at this version. */
  overall: number;
  createdAt: string;
}

export interface StoredVersion {
  report: Report;
  summary: VersionSummary;
  patch?: ReportPatch;
}

export interface PatchResult {
  version: number;
  overallBefore: number;
  overallAfter: number;
  changed: string[];
}

export interface StageResult {
  ok: boolean;
  stage?: Stage;
  /** Present on a 409 gate refusal (surfaced via ApiError.body). */
  overall?: number;
  gate?: number;
  reason?: string;
}

/** GET /v1/personas card. */
export interface PersonaCard {
  id: PersonaId;
  name: string;
  initials: string;
  color: string;
  /** 0..4 */
  wave: number;
  tier: "fast" | "standard" | "deep";
  owns: string[];
  /** Personas whose dossiers this one reads (earlier waves). */
  reads: string[];
  mandate: string;
}

/** GET /v1/settings. Read payload: no key material, only hasKey/keyLast4. (contracts' `Settings` is an empty $defs holder.) */
export type SettingSource = "saved" | "env" | "default";
export interface SettingsView {
  providers: Provider[];
  tiers: TierMap;
  limits: Limits;
  search: Search;
  source: { providers: SettingSource; tiers: SettingSource; limits: SettingSource; search: SettingSource };
}


/* ---------- builder profile (local shapes: no contract schema for profile payloads yet; mirror services/profile) ---------- */

export type ProfileTier = "profile" | "private" | "style";
export type FactStatus = "pending" | "confirmed";

/** A proposed or confirmed fact. `text` of private-tier facts is the owner's own; agents only get derived numbers. */
export interface ProfileFact {
  id: string;
  text: string;
  nodeType: string;
  tier: ProfileTier;
  confidence: "low" | "med" | "high";
  status: FactStatus;
  source: string;
  level?: number;
  props?: Record<string, string | number | boolean>;
}

/** Counts per sensitivity category. Dropped text is never returned. */
export type DroppedCounts = Record<string, number>;

export interface ProfileImportResult {
  dropped: DroppedCounts;
  facts: ProfileFact[];
  invalid: number;
}

export interface ProfileImportLog {
  source: string;
  at: string;
  chars: number;
  kept: number;
  dropped: DroppedCounts;
  facts: number;
}

export interface ProfileFacts {
  facts: ProfileFact[];
  imports: ProfileImportLog[];
}

export interface GraphNode {
  id: string;
  type: string;
  label: string;
  tier: ProfileTier;
  conf: string;
  status: string;
  src: string;
  level?: number;
  props?: Record<string, string | number | boolean>;
}

export interface GraphEdge {
  s: string;
  rel: string;
  t: string;
}

export interface ProfileGraph {
  userId: string;
  version: number;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface CoverageRow {
  capability: string;
  need: number;
  have: number;
  /** The engine says `gap` for what the UI calls missing. */
  status: "covered" | "partial" | "gap" | "unknown";
  /** Graph node ids providing the evidence. */
  via: string[];
  plan?: "you" | "learn" | "outsource" | "advisor" | "partner" | "confirm";
}

/** The context agents receive from the graph engine (see engines/graph-engine AgentContext). */
export interface CoverageAgentContext {
  graphVersion: number;
  covered: { capability: string; evidence: string[] }[];
  gaps: { capability: string; status: string; plan?: string | null }[];
  constraints: { id: string }[];
  capacity: { hoursPerWeek: number; hoursConfirmed: boolean };
  financeDerived: Record<string, number | boolean>;
  planningStyle: string[];
  neverUsed: string[];
}

export interface ProfileCoverage {
  rows: CoverageRow[];
  founderFit: number;
  agentContext: CoverageAgentContext;
}

/** GET /v1/profile/agent-context: exactly what personas see. */
export interface ProfileAgentContext {
  graphVersion: number;
  /** Profile-tier nodes only; props reduced to capabilities and blocking. */
  nodes: GraphNode[];
  edges: GraphEdge[];
  financeDerived: Record<string, number | boolean>;
  coverage?: CoverageAgentContext;
}

export interface ProfileScenario {
  market: string;
  funding: string;
}

/* ---------- errors ---------- */

/** Error bodies are `{ error, messages? }` (also tolerates `violations` and problem+json `title`/`detail`). */
export class ApiError extends Error {
  readonly status: number;
  readonly error: string;
  readonly messages: string[];
  /** Parsed JSON body (never the request). Useful for 409 gate responses. */
  readonly body: unknown;
  constructor(status: number, error: string, messages: string[] = [], body?: unknown) {
    super(error);
    this.name = "ApiError";
    this.status = status;
    this.error = error;
    this.messages = messages;
    this.body = body;
  }
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

const MAX_MESSAGE = 300;
const clip = (s: string): string => (s.length > MAX_MESSAGE ? `${s.slice(0, MAX_MESSAGE)}…` : s);

export function parseErrorBody(status: number, body: unknown): ApiError {
  if (typeof body === "object" && body !== null) {
    const o = body as Record<string, unknown>;
    const error = typeof o.error === "string" ? o.error : typeof o.title === "string" ? o.title : `request failed (${status})`;
    const messages = [...strings(o.messages), ...strings(o.violations)];
    if (typeof o.detail === "string") messages.push(o.detail);
    // Server and upstream text is shown to the user: cap it so a provider echoing a long body cannot flood the UI.
    return new ApiError(status, clip(error), messages.slice(0, 10).map(clip), body);
  }
  return new ApiError(status, status === 0 ? "network error" : `request failed (${status})`, [], body);
}

/* ---------- client ---------- */

export interface ApiOptions {
  /** Default "" (same origin). */
  baseUrl?: string;
  fetch?: typeof fetch;
}

type Query = Record<string, string | number | undefined>;

export function createApi(opts: ApiOptions = {}) {
  const base = (opts.baseUrl ?? "").replace(/\/$/, "");
  const doFetch: typeof fetch = (...a) => (opts.fetch ?? fetch)(...a);

  async function request<T>(method: string, path: string, init: { query?: Query; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(init.query ?? {})) if (v !== undefined) qs.set(k, String(v));
    const url = `${base}${path}${qs.size ? `?${qs}` : ""}`;
    let res: Response;
    try {
      res = await doFetch(url, {
        method,
        // The server demands a JSON content-type on every non-GET (CSRF guard), even without a body.
        headers: { accept: "application/json", ...(method !== "GET" ? { "content-type": "application/json" } : {}) },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        ...(init.signal ? { signal: init.signal } : {}),
      });
    } catch (e) {
      if (init.signal?.aborted) throw e;
      throw new ApiError(0, "network error", ["could not reach the server"]);
    }
    let parsed: unknown;
    const text = await res.text();
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
    }
    if (!res.ok) throw parseErrorBody(res.status, parsed);
    return parsed as T;
  }

  const e = encodeURIComponent;
  type Sig = { signal?: AbortSignal };

  return {
    ideas: {
      list: (o: Sig = {}) => request<Idea[]>("GET", "/v1/ideas", o),
      get: (id: string, o: Sig = {}) => request<Idea>("GET", `/v1/ideas/${e(id)}`, o),
      /** `raw` 10..4000 chars. `id` optional (^[a-z0-9-]{3,64}$). */
      create: (body: { raw: string; id?: string }) => request<Idea>("POST", "/v1/ideas", { body }),
      /** Move to the next stage. Rejects with ApiError 409 (body has overall/gate) when below the gate. */
      setStage: (id: string, to: Stage) => request<StageResult>("POST", `/v1/ideas/${e(id)}/stage`, { body: { to } }),
    },
    reports: {
      versions: (ideaId: string, o: Sig = {}) => request<VersionSummary[]>("GET", `/v1/reports/${e(ideaId)}/versions`, o),
      version: (ideaId: string, v: number | "latest", o: Sig = {}) => request<StoredVersion>("GET", `/v1/reports/${e(ideaId)}/versions/${e(String(v))}`, o),
      diff: (ideaId: string, from: number, to: number, o: Sig = {}) => request<ReportDiff>("GET", `/v1/reports/${e(ideaId)}/diff`, { ...o, query: { from, to } }),
    },
    patches: {
      /** The founder (user) proposes a patch; the API validates and is the only writer. */
      submit: (ideaId: string, patch: ReportPatch) => request<PatchResult>("POST", `/v1/reports/${e(ideaId)}/patches`, { body: patch }),
    },
    runs: {
      start: (body: RunStartRequest) => request<RunStartResponse>("POST", "/v1/runs", { body }),
      status: (runId: string, o: Sig = {}) => request<RunStatus>("GET", `/v1/runs/${e(runId)}`, o),
      cancel: (runId: string) => request<unknown>("POST", `/v1/runs/${e(runId)}/cancel`, { body: {} }),
      list: (ideaId: string, o: Sig = {}) => request<RunStatus[]>("GET", "/v1/runs", { ...o, query: { ideaId } }),
    },
    qa: {
      questions: (ideaId: string, o: Sig = {}) => request<QuestionList>("GET", `/v1/ideas/${e(ideaId)}/questions`, o),
      answer: (ideaId: string, body: { questionId: string; answer: string }) => request<AnswerResult>("POST", `/v1/ideas/${e(ideaId)}/answers`, { body }),
    },
    personas: {
      list: (o: Sig = {}) => request<PersonaCard[]>("GET", "/v1/personas", o),
    },
    profile: {
      import: (body: { text: string; source: string }, o: Sig = {}) => request<ProfileImportResult>("POST", "/v1/profile/import", { ...o, body }),
      facts: (status?: FactStatus, o: Sig = {}) => request<ProfileFacts>("GET", "/v1/profile/facts", { ...o, query: { status } }),
      confirm: (id: string) => request<ProfileFact>("POST", `/v1/profile/facts/${e(id)}/confirm`, { body: {} }),
      remove: (id: string) => request<{ ok: boolean }>("DELETE", `/v1/profile/facts/${e(id)}`),
      merge: (ids: string[], text: string) => request<ProfileFact>("POST", "/v1/profile/facts/merge", { body: { ids, text } }),
      graph: (o: Sig = {}) => request<ProfileGraph>("GET", "/v1/profile/graph", o),
      coverage: (ideaId: string, sc: ProfileScenario, o: Sig = {}) => request<ProfileCoverage>("GET", "/v1/profile/coverage", { ...o, query: { ideaId, ...sc } }),
      agentContext: (ideaId: string | undefined, sc: ProfileScenario, o: Sig = {}) => request<ProfileAgentContext>("GET", "/v1/profile/agent-context", { ...o, query: { ideaId, ...sc } }),
    },
    settings: {
      get: (o: Sig = {}) => request<SettingsView>("GET", "/v1/settings", o),
      /** POST creates, returns the new settings view. `apiKey` is write-only. */
      createProvider: (body: ProviderWrite) => request<SettingsView>("POST", "/v1/settings/providers", { body }),
      updateProvider: (id: string, body: ProviderWrite) => request<SettingsView>("PUT", `/v1/settings/providers/${e(id)}`, { body }),
      deleteProvider: (id: string) => request<SettingsView>("DELETE", `/v1/settings/providers/${e(id)}`),
      testProvider: (id: string) => request<ProviderTestResult>("POST", `/v1/settings/providers/${e(id)}/test`, { body: {} }),
      putTiers: (body: TierMap) => request<SettingsView>("PUT", "/v1/settings/tiers", { body }),
      putLimits: (body: Limits) => request<SettingsView>("PUT", "/v1/settings/limits", { body }),
      putSearch: (body: SearchWrite) => request<SettingsView>("PUT", "/v1/settings/search", { body }),
    },
  };
}

export type Api = ReturnType<typeof createApi>;

/** App-wide instance. Tests build their own with `createApi({ fetch })`. */
export const api: Api = createApi();
