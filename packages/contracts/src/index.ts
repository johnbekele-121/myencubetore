// Public surface of @mye/contracts. Types are generated from ../schemas (run `pnpm gen`);
// this file only re-exports them under stable names plus hand-written runtime helpers.
export type {
  Report,
  Scenario,
  Dimension,
  Finding,
  VersionSummary,
  Grounding,
  Assumption,
  Source,
  PersonaId,
  ReportDiff,
} from "../gen/ts/report.js";
export type { ReportPatch, Op as PatchOp } from "../gen/ts/patch.js";
export type { RunEvent, Mode } from "../gen/ts/events.js";
export type {
  RunStartRequest,
  RunStartResponse,
  RunCreateRequest,
  RunStatus,
  RejectedPatch,
  InternalEventBatch,
} from "../gen/ts/runs.js";
export type {
  Provider,
  ModelInfo,
  TierMap,
  TierRoute,
  TierRef,
  Limits,
  Search,
  Settings,
  ProviderWrite,
  SearchWrite,
  ProviderTestResult,
} from "../gen/ts/settings.js";
export type { TierMap as TierMapWrite, Limits as LimitsWrite } from "../gen/ts/settings.js";
export type { UiAction } from "../gen/ts/ui-action.js";
export type { BuilderGraph, Node as GraphNode, Edge as GraphEdge, NodeType, Tier } from "../gen/ts/graph.js";
export type { PersonaSpec } from "../gen/ts/persona.js";
export type {
  EngineCall,
  Requirement,
  CoverageRow,
  Verdict,
  ConfidenceLevel,
  Lens,
  AssessInput,
  EvidenceCounts,
  EvidenceDelta,
  NextLevel,
  DimensionAssessment,
  Dealbreaker,
  Reason as AssessmentReason,
  Assessment,
  OverallOutput,
  UnitEconomicsInput,
  UnitEconomicsOutput,
} from "../gen/ts/engine.js";
export type {
  Question,
  ProposedQuestion,
  AnswerRequest,
  AnswerVerdict,
  AnswerRecord,
  QuestionList,
  EvaluateAnswerRequest,
  EvaluateAnswerResponse,
  Rescore,
  RescoreRefusalCode,
  AnswerResponse,
  RescoreAnswer,
  RescoreRequest,
  RescoreAccepted,
} from "../gen/ts/qa.js";
export type { Rubric as DimensionRubric, Band as RubricBand } from "../gen/ts/rubric.js";
export type { ChatMode, ChatTurnRequest, ChatTurnAccepted, ChatTurnForward, ReportDigest, ChatMessage, ChatSession } from "../gen/ts/chat.js";
export type { Stage, StageChangeRequest, StageState, PrototypeSpec, BuildPlan, LaunchBundle } from "../gen/ts/stages.js";
export type {
  IdeaDigestRequest,
  IdeaDigest,
  IdeaUpdate,
  BriefField,
  IntakeField,
  IdeaBrief,
  PartialScenario,
  IntakeOption,
  IntakeQuestion,
  IntakeAnswer,
  IntakeExchange,
  IntakeStatus,
  IntakeTurnRequest,
  IntakeTurnResponse,
  IntakeAnswerRequest,
  IntakeState,
  IdeaCreate,
  Idea,
} from "../gen/ts/ideas.js";
export type {
  Fact as ProfileFact,
  FactProps as ProfileFactProps,
  FactNodeType as ProfileFactNodeType,
  DroppedCounts,
  ImportRequest as ProfileImportRequest,
  DocumentStatus as ProfileDocumentStatus,
  ProfileDocument,
  ProfileDocumentDetail,
  DocumentList as ProfileDocumentList,
  ImportAccepted as ProfileImportAccepted,
  ImportLogEntry as ProfileImportLog,
  FactList as ProfileFacts,
  MergeRequest as ProfileMergeRequest,
  OkResponse as ProfileOk,
  FinanceDerived,
  CoverageAgentContext,
  CoverageResult as ProfileCoverage,
  AgentContext as ProfileAgentContext,
  Error as ProfileError,
  ProfileQuestionKind,
  ProfileQuestionStatus,
  ProfileQuestionOption,
  ProfileQuestionAnswer,
  ProfileQuestion,
  ProfileQuestionList,
  ProfileQuestionResult,
} from "../gen/ts/profile.js";

export * from "./anchors.js";
export * from "./events.js";
export * from "./schemas.js";
