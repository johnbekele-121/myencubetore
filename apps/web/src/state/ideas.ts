import { api, type Idea } from "../api/client";
import { useQuery, type UseQueryResult } from "./useQuery";

/** Cache key of the ideas list. The workspace invalidates it after creating an idea. */
export const IDEAS_KEY = "ideas";

/** The ideas list, shared by the workspace and the shell's idea switcher. */
export function useIdeas(): UseQueryResult<Idea[]> {
  return useQuery<Idea[]>(IDEAS_KEY, (signal) => api.ideas.list({ signal }));
}
