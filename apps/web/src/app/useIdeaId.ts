import { useParams } from "react-router-dom";

/** The current idea comes from the URL (/ideas/:ideaId/...). Undefined on / and /settings. */
export function useIdeaId(): string | undefined {
  return useParams().ideaId;
}
