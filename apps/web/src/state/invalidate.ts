// One helper per domain event, each invalidating every key the event can affect.
// Features import from here, never hand-pick keys after a mutation.
import { invalidate, invalidatePrefix } from "./useQuery";

/** Query keys per domain. Keep in sync with the `useQuery` call sites. */
export const keys = {
  ideas: "ideas",
  idea: (id: string) => `idea:${id}`,
  runs: (id: string) => `runs:${id}`,
  questions: (id: string) => `questions:${id}`,
  reportPrefix: (id: string) => `report:${id}:`,
  stagesPrefix: (id: string) => `stages:${id}:`,
  /** Every builder-profile query (facts, graph, coverage, founder fit, documents, questions). */
  profilePrefix: "profile:",
  profileQuestionsOpen: "profile:questions:open",
  profileQuestionsAll: "profile:questions:all",
} as const;

/** The builder profile changed (a question answered or skipped): facts, graph, coverage, founder fit, documents and questions re-read. */
export function onProfileChanged(): void {
  invalidatePrefix(keys.profilePrefix);
}

/** A report changed (patch, QA accept, approve, manual score, new run version). */
export function onReportWritten(ideaId: string): void {
  invalidatePrefix(keys.reportPrefix(ideaId));
  invalidate(keys.idea(ideaId));
  invalidate(keys.ideas);
  // "a newer report exists" warnings and the gate live in the stage state
  invalidatePrefix(keys.stagesPrefix(ideaId));
}

/** The idea's stage changed, or a stage artefact was generated or saved. */
export function onStageChanged(ideaId: string): void {
  invalidatePrefix(keys.stagesPrefix(ideaId));
  invalidate(keys.idea(ideaId));
  invalidate(keys.ideas);
}

/** The idea's brief, scenario or intake status changed (an intake answer, a scenario edit, a copy). */
export function onIntakeChanged(ideaId: string): void {
  invalidate(keys.idea(ideaId));
  invalidate(keys.ideas);
}

/** A run was started for the idea. */
export function onRunStarted(ideaId: string): void {
  invalidate(keys.ideas);
  invalidate(keys.runs(ideaId));
}

/** A run reached done or error (from any page). Re-reads the whole idea domain. */
export function onRunTerminal(ideaId: string): void {
  invalidate(keys.ideas);
  invalidate(keys.idea(ideaId));
  invalidate(keys.runs(ideaId));
  invalidate(keys.questions(ideaId));
  invalidatePrefix(keys.reportPrefix(ideaId));
  invalidatePrefix(keys.stagesPrefix(ideaId));
}

/** Q&A answers can change the report (accepted answer) and always the question list. */
export function onAnswersSaved(ideaId: string, reportChanged: boolean): void {
  invalidate(keys.questions(ideaId));
  if (reportChanged) onReportWritten(ideaId);
}
