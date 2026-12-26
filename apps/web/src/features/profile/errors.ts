import { ApiError } from "../../api/client";

export interface ProfileProblem {
  title: string;
  detail: string;
  /** Offer a link to Settings. */
  settings?: boolean;
}

/** The machine code of a profile error body (`{ error: { code } }`), if any. */
export function errorCode(e: unknown): string | undefined {
  if (!(e instanceof ApiError)) return undefined;
  const err = (e.body as { error?: unknown } | undefined)?.error;
  const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  if (typeof code === "string") return code;
  // tolerate a bare code body: `{ error: "not_open" }`
  return typeof err === "string" && /^[a-z][a-z_]*$/.test(err) ? err : undefined;
}

/** Fixed, user-facing texts. Server messages are not shown, so nothing submitted can come back. */
export function profileProblem(e: unknown): ProfileProblem {
  if (!(e instanceof ApiError)) return { title: "Something went wrong", detail: "Try again in a moment." };
  const code = errorCode(e);
  switch (e.status) {
    case 0:
      return { title: "Could not reach the server", detail: "Check that the app is running and try again." };
    case 409:
      if (code === "question_open") return { title: "A question about this fact is still open", detail: "Answer or skip it in Needs your input, then confirm the fact." };
      if (code === "too_many_documents") return { title: "Too many imported documents", detail: "Wait for the queue to finish or delete old documents first." };
      return code === "too_many_pending"
        ? { title: "Too many facts waiting for review", detail: "Confirm or remove pending facts, then import again." }
        : { title: "Conflict", detail: "The request conflicts with the current state." };
    case 413:
      return { title: "That text is too large", detail: "Keep each import under 50,000 characters." };
    case 422:
      return code === "merge_refused"
        ? {
            title: "These facts cannot be merged",
            detail:
              "Merge only facts of the same type and tier. Amounts belong to private facts, and sensitive content is never stored. Edit the text and try again.",
          }
        : { title: "Request not accepted", detail: "Check the values and try again." };
    case 429:
      return { title: "Daily token budget reached", detail: "Raise the limit in Settings or try again tomorrow.", settings: true };
    case 502:
      return code === "extraction_failed"
        ? { title: "No usable facts found", detail: "The model returned nothing usable and nothing was stored. Try shorter or clearer text." }
        : { title: "The server could not complete the request", detail: "Try again in a moment." };
    case 503:
      return code === "no_provider"
        ? { title: "No model provider is available", detail: "Add a provider and a fast-tier model in Settings, then import again.", settings: true }
        : { title: "The engine is unavailable", detail: "Try again in a moment." };
    case 504:
      return { title: "The request timed out", detail: "Try again; a shorter text is faster." };
    default:
      return { title: "Something went wrong", detail: "Try again in a moment." };
  }
}
