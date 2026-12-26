import { Link } from "react-router-dom";
import { Badge, Button, ErrorState } from "@mye/ui";
import type { ProfileTier } from "../../api/client";
import { keys } from "../../state/invalidate";
import { profileProblem } from "./errors";

export const TIER_INFO: Record<ProfileTier, { tone: "accent" | "warn" | "neutral"; line: string }> = {
  profile: { tone: "accent", line: "Agents read these facts as written." },
  private: { tone: "warn", line: "Only you see the text. Agents get derived numbers only." },
  style: { tone: "neutral", line: "Shapes how plans are formatted; never used for scoring." },
};

export function TierBadge({ tier }: { tier: ProfileTier }) {
  const info = TIER_INFO[tier] ?? TIER_INFO.profile;
  return (
    <Badge tone={info.tone} title={info.line}>
      {tier}
    </Badge>
  );
}

/** Anchor segments allow letters, digits, `_`, `.` and `-` only. */
export const seg = (s: string): string => s.replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 64) || "x";

export const humanize = (s: string): string => s.replace(/[_-]+/g, " ");

export function ProblemView({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const p = profileProblem(error);
  return (
    <ErrorState
      title={p.title}
      message={
        <>
          {p.detail}
          {p.settings ? (
            <>
              {" "}
              <Link to="/settings">Open Settings</Link>
            </>
          ) : null}
        </>
      }
      {...(onRetry ? { onRetry } : {})}
    />
  );
}

export const KEYS = {
  facts: "profile:facts",
  questionsOpen: keys.profileQuestionsOpen,
  questionsAll: keys.profileQuestionsAll,
  graph: "profile:graph",
  documents: "profile:documents",
  document: (id: string) => `profile:document:${id}`,
  coverage: (idea: string, market: string, funding: string) => `profile:coverage:${idea}:${market}:${funding}`,
  context: (idea: string | undefined, market: string, funding: string) => `profile:context:${idea ?? "-"}:${market}:${funding}`,
};

export const PAGE_SIZE = 50;

/** Previous/next controls under a long table. Renders nothing when everything fits on one page. */
export function Pager({ page, pages, total, from, to, onPage, label }: { page: number; pages: number; total: number; from: number; to: number; onPage: (p: number) => void; label: string }) {
  if (total === 0) return null;
  return (
    <nav className="pf-pager" aria-label={label}>
      <span className="pf-muted" aria-live="polite">
        Showing {from}–{to} of {total}
      </span>
      {pages > 1 ? (
        <span className="pf-pager-btns">
          <Button size="sm" disabled={page <= 1} onClick={() => onPage(page - 1)}>
            Previous
          </Button>
          <span className="pf-muted">
            Page {page} of {pages}
          </span>
          <Button size="sm" disabled={page >= pages} onClick={() => onPage(page + 1)}>
            Next
          </Button>
        </span>
      ) : null}
    </nav>
  );
}
