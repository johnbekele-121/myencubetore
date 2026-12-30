// Typed fetch client for the Node API (same origin; Vite proxies /v1 in dev). One function per endpoint.
// Never logs request bodies or headers: settings calls carry API keys.
import type {
  AnswerVerdict,
  ChatSession,
  ChatTurnAccepted,
  ChatTurnRequest,
  BuilderGraph,
  CoverageAgentContext,
  CoverageRow,
  DroppedCounts,
  GraphEdge as ContractGraphEdge,
  Idea as ContractIdea,
  IdeaBrief,
  IdeaCreate,
  IdeaUpdate,
  VersionSummary,
  IntakeAnswer,
  IntakeAnswerRequest,
  IntakeExchange,
  IntakeField,
  IntakeOption,
  IntakeQuestion,
  IntakeState,
  PartialScenario,
  GraphNode as ContractGraphNode,
  ProfileAgentContext,
  StageState,
  PrototypeSpec,
  BuildPlan,
  LaunchBundle,
  ProfileCoverage,
  ProfileFact,
  ProfileFacts,
  ProfileImportLog,
  ProfileImportAccepted,
  ProfileDocument,
  ProfileDocumentDetail,
  ProfileDocumentList,
  ProfileDocumentStatus,
  ProfileQuestion,
  ProfileQuestionAnswer,
  ProfileQuestionList,
  ProfileQuestionResult,
  Tier,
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
  RunCreateRequest,
  RunStartResponse,
  RunStatus,
  Rescore,
  Finding,
  Search,
  SearchWrite,
  TierMap,
} from "@mye/contracts";

export type { Rescore };
export type { ReportDiff, CoverageRow, PrototypeSpec, BuildPlan, LaunchBundle, StageState };
export type { IdeaBrief, IdeaCreate, IdeaUpdate, IntakeAnswer, IntakeAnswerRequest, IntakeExchange, IntakeField, IntakeOption, IntakeQuestion, IntakeState, PartialScenario, RunCreateRequest };

/** POST /v1/ideas/:id/answers response. */
export interface AnswerResult {
  verdict: AnswerVerdict;
  question: Question;
  version?: number;
  patchError?: string;
  /** Set when the answer was accepted or partial and a re-score was started or skipped. */
  rescore?: Rescore;
}

/* ---------- shapes the API returns that contracts do not (yet) generate ---------- */

export type Stage = "dd" | "prototype" | "plan" | "launch";

/** The stored idea (contract). `intakeStatus` is absent until the guided intake was started. */
export type Idea = ContractIdea;

/** Contract type: `verdict`, `confidence` and `assessment` are absent on stored versions from before the scoring model (the browser then assesses). The list route omits `assessment`. */
export type { VersionSummary };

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

/** POST /v1/ideas/:id/stage success: the new stage and the gate for the next move. */
export type StageResult = StageState;

/** POST /v1/ideas/:id/stage 409 body (surfaced via ApiError.body); the gate fields are present on a score-gate refusal. */
export interface StageRefusal {
  error: string;
  violations?: string[];
  ok?: false;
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


/* ---------- builder profile (shapes from packages/contracts profile.schema.json) ---------- */

export type { ProfileFact, ProfileImportAccepted, ProfileDocument, ProfileDocumentDetail, ProfileDocumentList, ProfileDocumentStatus, ProfileQuestion, ProfileQuestionAnswer, ProfileQuestionList, ProfileQuestionResult, ProfileImportLog, ProfileFacts, DroppedCounts, CoverageAgentContext, ProfileCoverage, ProfileAgentContext };
export type ProfileTier = Tier;
export type FactStatus = ProfileFact["status"];
export type ProfileQuestionStatusFilter = "open" | "all";
export type GraphNode = ContractGraphNode;
export type GraphEdge = ContractGraphEdge;
export type ProfileGraph = BuilderGraph;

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

/** The filename from a Content-Disposition header (quoted or bare), or undefined. */
export function filenameFromDisposition(header: string | null | undefined): string | undefined {
  const m = /filename="?([^";]+)"?/i.exec(header ?? "");
  return m?.[1]?.trim() || undefined;
}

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
  const optional = <T,>(p: Promise<T>): Promise<T | null> => p.catch((err: unknown) => (err instanceof ApiError && err.status === 404 ? null : Promise.reject(err)));
  type Sig = { signal?: AbortSignal };

  /** GET a binary body. Errors become ApiError like `request`; the filename comes from Content-Disposition when present. */
  async function fetchBlob(path: string): Promise<{ blob: Blob; filename?: string }> {
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, { method: "GET" });
    } catch {
      throw new ApiError(0, "network error", ["could not reach the server"]);
    }
    if (!res.ok) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(await res.text());
      } catch {
        parsed = undefined;
      }
      throw parseErrorBody(res.status, parsed);
    }
    const filename = filenameFromDisposition(res.headers.get("content-disposition"));
    return { blob: await res.blob(), ...(filename ? { filename } : {}) };
  }

  return {
    ideas: {
      list: (o: Sig = {}) => request<Idea[]>("GET", "/v1/ideas", o),
      get: (id: string, o: Sig = {}) => request<Idea>("GET", `/v1/ideas/${e(id)}`, o),
      /** `{ raw }` (10..4000 chars, optional `id`) or `{ copyOf: ideaId }` (copies text, title, brief and scenario). */
      create: (body: IdeaCreate) => request<Idea>("POST", "/v1/ideas", { body }),
      /** PATCH: at least one of `title` (3..80), `summary` (10..280) and `scenario` ({ market?, funding? }). */
      update: (id: string, patch: IdeaUpdate) => request<Idea>("PATCH", `/v1/ideas/${e(id)}`, { body: patch }),
      /** Regenerate title and summary (model call). 429 budget, 502, 503 no provider, 504. */
      digest: (id: string) => request<Idea>("POST", `/v1/ideas/${e(id)}/digest`, { body: {} }),
      /** Move to the next stage. Rejects with ApiError 409 (body has overall/gate) when below the gate. */
      setStage: (id: string, to: Stage) => request<StageResult>("POST", `/v1/ideas/${e(id)}/stage`, { body: { to } }),
    },
    intake: {
      /** Current intake state; `status: "none"` means it was never started (POST `{}` starts it). */
      get: (ideaId: string, o: Sig = {}) => request<IntakeState>("GET", `/v1/ideas/${e(ideaId)}/intake`, o),
      /** `{}` starts or resumes; `answers`, `finish`, `restart` advance it. A model call: may take seconds. 409 turn running, 422 invalid answer, 429 budget, 502/503/504 model. */
      answer: (ideaId: string, body: IntakeAnswerRequest = {}, o: Sig = {}) => request<IntakeState>("POST", `/v1/ideas/${e(ideaId)}/intake`, { ...o, body }),
    },
    stages: {
      /** Current stage and the gate for the next move. */
      state: (ideaId: string, o: Sig = {}) => request<StageState>("GET", `/v1/ideas/${e(ideaId)}/stage`, o),
      /** null when nothing is saved yet (404). */
      prototype: (ideaId: string, o: Sig = {}) => optional(request<PrototypeSpec>("GET", `/v1/ideas/${e(ideaId)}/prototype`, o)),
      generatePrototype: (ideaId: string) => request<PrototypeSpec>("POST", `/v1/ideas/${e(ideaId)}/prototype`, { body: {} }),
      savePrototype: (ideaId: string, spec: PrototypeSpec) => request<PrototypeSpec>("PUT", `/v1/ideas/${e(ideaId)}/prototype`, { body: spec }),
      plan: (ideaId: string, o: Sig = {}) => optional(request<BuildPlan>("GET", `/v1/ideas/${e(ideaId)}/plan`, o)),
      generatePlan: (ideaId: string) => request<BuildPlan>("POST", `/v1/ideas/${e(ideaId)}/plan`, { body: {} }),
      savePlan: (ideaId: string, plan: BuildPlan) => request<BuildPlan>("PUT", `/v1/ideas/${e(ideaId)}/plan`, { body: plan }),
      launch: (ideaId: string, format: LaunchBundle["format"], o: Sig = {}) => request<LaunchBundle>("GET", `/v1/ideas/${e(ideaId)}/launch`, { ...o, query: { format } }),
      /** The bundle as a Blob plus the server's filename (Content-Disposition), if any. */
      download: (ideaId: string, format: LaunchBundle["format"]) => fetchBlob(`/v1/ideas/${e(ideaId)}/launch/export?format=${format}`),
    },
    reports: {
      versions: (ideaId: string, o: Sig = {}) => request<VersionSummary[]>("GET", `/v1/reports/${e(ideaId)}/versions`, o),
      version: (ideaId: string, v: number | "latest", o: Sig = {}) => request<StoredVersion>("GET", `/v1/reports/${e(ideaId)}/versions/${e(String(v))}`, o),
      diff: (ideaId: string, from: number, to: number, o: Sig = {}) => request<ReportDiff>("GET", `/v1/reports/${e(ideaId)}/diff`, { ...o, query: { from, to } }),
      /** The report as a PDF Blob plus a filename (Content-Disposition, else `report-v<N>.pdf`). `version` omitted = latest. */
      pdf: async (ideaId: string, version?: number): Promise<{ blob: Blob; filename: string }> => {
        const q = version === undefined ? "" : `?version=${e(String(version))}`;
        const { blob, filename } = await fetchBlob(`/v1/ideas/${e(ideaId)}/report.pdf${q}`);
        return { blob, filename: filename ?? `report-v${version ?? "latest"}.pdf` };
      },
    },
    patches: {
      /** The founder (user) proposes a patch; the API validates and is the only writer. */
      submit: (ideaId: string, patch: ReportPatch) => request<PatchResult>("POST", `/v1/reports/${e(ideaId)}/patches`, { body: patch }),
    },
    runs: {
      /** The server fills raw, scenario and brief from the idea. 409 `brief_incomplete` when the brief is not ready. */
      start: (body: RunCreateRequest) => request<RunStartResponse>("POST", "/v1/runs", { body }),
      status: (runId: string, o: Sig = {}) => request<RunStatus>("GET", `/v1/runs/${e(runId)}`, o),
      cancel: (runId: string) => request<unknown>("POST", `/v1/runs/${e(runId)}/cancel`, { body: {} }),
      list: (ideaId: string, o: Sig = {}) => request<RunStatus[]>("GET", "/v1/runs", { ...o, query: { ideaId } }),
    },
    qa: {
      questions: (ideaId: string, o: Sig = {}) => request<QuestionList>("GET", `/v1/ideas/${e(ideaId)}/questions`, o),
      answer: (ideaId: string, body: { questionId: string; answer: string }) => request<AnswerResult>("POST", `/v1/ideas/${e(ideaId)}/answers`, { body }),
      /** 202 `{rescore}`. 409 one in flight, attempts used up, or the question is not accepted or partial; 422 the report is from before the new scoring. */
      rescore: (ideaId: string, questionId: string) => request<{ rescore: Rescore }>("POST", `/v1/ideas/${e(ideaId)}/questions/${e(questionId)}/rescore`, { body: {} }),
    },
    personas: {
      list: (o: Sig = {}) => request<PersonaCard[]>("GET", "/v1/personas", o),
    },
    chat: {
      /** 202 {sessionId, turnId}. 409 = this session already has a turn running. Events: GET /v1/runs/:turnId/events. */
      turn: (body: ChatTurnRequest) => request<ChatTurnAccepted>("POST", "/v1/chat/turns", { body }),
      /** Session metadata for an idea (messages come from `session`). */
      sessions: (ideaId?: string, o: Sig = {}) => request<ChatSession[]>("GET", "/v1/chat/sessions", { ...o, query: { ideaId } }),
      /** Latest messages; `before` is a message id cursor for older pages. */
      session: (id: string, before?: string, o: Sig = {}) => request<ChatSession>("GET", `/v1/chat/sessions/${e(id)}`, { ...o, query: { before } }),
    },
    profile: {
      import: (body: { text: string; source: string }, o: Sig = {}) => request<ProfileImportAccepted>("POST", "/v1/profile/import", { ...o, body }),
      documents: (o: Sig = {}) => request<ProfileDocumentList>("GET", "/v1/profile/documents", o),
      document: (id: string, o: Sig = {}) => request<ProfileDocumentDetail>("GET", `/v1/profile/documents/${e(id)}`, o),
      retryDocument: (id: string) => request<ProfileImportAccepted>("POST", `/v1/profile/documents/${e(id)}/retry`, { body: {} }),
      deleteDocument: (id: string) => request<{ ok: boolean }>("DELETE", `/v1/profile/documents/${e(id)}`),
      facts: (status?: FactStatus, o: Sig = {}) => request<ProfileFacts>("GET", "/v1/profile/facts", { ...o, query: { status } }),
      confirm: (id: string) => request<ProfileFact>("POST", `/v1/profile/facts/${e(id)}/confirm`, { body: {} }),
      remove: (id: string) => request<{ ok: boolean }>("DELETE", `/v1/profile/facts/${e(id)}`),
      merge: (ids: string[], text: string) => request<ProfileFact>("POST", "/v1/profile/facts/merge", { body: { ids, text } }),
      questions: {
        /** `open` (default on the server) or `all` (up to 50 newest, open first). */
        list: (status?: ProfileQuestionStatusFilter, o: Sig = {}) => request<ProfileQuestionList>("GET", "/v1/profile/questions", { ...o, query: { status } }),
        /** 409 `not_open`, 422 `nothing_to_store`, 502 `clarify_failed`. Never log the body: it may hold typed text. */
        answer: (id: string, body: ProfileQuestionAnswer) => request<ProfileQuestionResult>("POST", `/v1/profile/questions/${e(id)}/answer`, { body }),
        dismiss: (id: string) => request<ProfileQuestionResult>("POST", `/v1/profile/questions/${e(id)}/dismiss`, { body: {} }),
      },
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
