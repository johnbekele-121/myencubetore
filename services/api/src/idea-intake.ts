import type { IntakeTurnRequest, IntakeTurnResponse } from "@mye/contracts";
import { checkIntakeTurnResponse } from "./validate.js";

/** One turn of the guided idea intake (services/agents, stateless). */
export interface IdeaIntake {
  turn(req: IntakeTurnRequest): Promise<IntakeTurnResponse>;
}

/** The turn failed; `status` is what the api reports (429, 502, 503 or 504). Messages never carry upstream text or the idea. */
export class IdeaIntakeError extends Error {
  constructor(
    readonly status: 429 | 502 | 503 | 504,
    message: string,
  ) {
    super(message);
  }
}

export interface HttpIdeaIntakeOptions {
  agentsUrl: string;
  internalToken: string | undefined;
  fetch?: typeof fetch;
  /** A model turn with several questions can be slow; default 45 s. */
  timeoutMs?: number;
}

const UPSTREAM: Record<number, [429 | 503 | 504, string]> = {
  429: [429, "daily token budget reached"],
  503: [503, "no model provider available"],
  504: [504, "intake turn timed out"],
};

export function httpIdeaIntake(opts: HttpIdeaIntakeOptions): IdeaIntake {
  const doFetch = opts.fetch ?? fetch;
  const base = opts.agentsUrl.replace(/\/$/, "");
  return {
    async turn(req) {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (opts.internalToken) headers.authorization = `Bearer ${opts.internalToken}`;
      let res: Response;
      try {
        res = await doFetch(`${base}/internal/ideas/intake`, { method: "POST", headers, body: JSON.stringify(req), signal: AbortSignal.timeout(opts.timeoutMs ?? 45_000) });
      } catch (e) {
        const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
        throw timedOut ? new IdeaIntakeError(504, "intake turn timed out") : new IdeaIntakeError(502, "idea intake unreachable");
      }
      if (!res.ok) {
        console.warn(JSON.stringify({ level: "warn", msg: "idea intake error", status: res.status }));
        const mapped = UPSTREAM[res.status];
        throw mapped ? new IdeaIntakeError(mapped[0], mapped[1]) : new IdeaIntakeError(502, `idea intake returned ${res.status}`);
      }
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        throw new IdeaIntakeError(502, "idea intake returned invalid JSON");
      }
      const checked = checkIntakeTurnResponse(body);
      if (!checked.ok) throw new IdeaIntakeError(502, "idea intake returned an invalid turn");
      return checked.value;
    },
  };
}
