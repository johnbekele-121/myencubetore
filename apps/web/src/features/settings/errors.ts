import { ApiError } from "../../api/client";

/** Server messages (already user-facing) or a generic line. Never includes request data. */
export function errorMessages(e: unknown): string[] {
  if (e instanceof ApiError) return e.messages.length ? e.messages : [e.error];
  return ["Something went wrong."];
}
