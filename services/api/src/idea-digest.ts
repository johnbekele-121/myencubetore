import type { IdeaDigest } from "@mye/contracts";
import { checkIdeaDigest } from "./validate.js";

/** Turns the founder's raw idea text into a clean title and one-sentence summary. */
export interface IdeaDigester {
  digest(raw: string): Promise<IdeaDigest>;
}

/** The digest failed; `status` is what the api reports (429, 502, 503 or 504). Messages never carry upstream text or the idea. */
export class IdeaDigestError extends Error {
  constructor(
    readonly status: 429 | 502 | 503 | 504,
    message: string,
  ) {
    super(message);
  }
}

export interface HttpIdeaDigesterOptions {
  agentsUrl: string;
  internalToken: string | undefined;
  fetch?: typeof fetch;
  /** The digest sits on the submit path, so the limit is short. */
  timeoutMs?: number;
}

const UPSTREAM: Record<number, [429 | 503 | 504, string]> = {
  429: [429, "daily token budget reached"],
  503: [503, "no model provider available"],
  504: [504, "digest timed out"],
};

export function httpIdeaDigester(opts: HttpIdeaDigesterOptions): IdeaDigester {
  const doFetch = opts.fetch ?? fetch;
  const base = opts.agentsUrl.replace(/\/$/, "");
  return {
    async digest(raw) {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (opts.internalToken) headers.authorization = `Bearer ${opts.internalToken}`;
      let res: Response;
      try {
        res = await doFetch(`${base}/internal/ideas/digest`, { method: "POST", headers, body: JSON.stringify({ raw }), signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000) });
      } catch (e) {
        const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
        throw timedOut ? new IdeaDigestError(504, "digest timed out") : new IdeaDigestError(502, "idea digester unreachable");
      }
      if (!res.ok) {
        console.warn(JSON.stringify({ level: "warn", msg: "idea digester error", status: res.status }));
        const mapped = UPSTREAM[res.status];
        throw mapped ? new IdeaDigestError(mapped[0], mapped[1]) : new IdeaDigestError(502, `idea digester returned ${res.status}`);
      }
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        throw new IdeaDigestError(502, "idea digester returned invalid JSON");
      }
      const checked = checkIdeaDigest(body);
      if (!checked.ok) throw new IdeaDigestError(502, "idea digester returned an invalid digest");
      return checked.value;
    },
  };
}
