// Open profile questions: one shared cached query for the sidebar count and the Profile screen (no polling of its own).
import { api as defaultApi, type Api, type ProfileQuestionList } from "../api/client";
import { keys } from "./invalidate";
import { useQuery, type UseQueryResult } from "./useQuery";

export function useOpenQuestions(api: Api = defaultApi): UseQueryResult<ProfileQuestionList> {
  return useQuery<ProfileQuestionList>(keys.profileQuestionsOpen, (signal) => api.profile.questions.list("open", { signal }));
}

/** Number of open questions, or undefined while loading or when the list cannot be read. */
export function useOpenQuestionCount(api: Api = defaultApi): number | undefined {
  return useOpenQuestions(api).data?.open;
}
