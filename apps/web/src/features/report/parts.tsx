// Presentational pieces shared by the Report and Versions screens. All model text is rendered as text.
import type { Assumption, Finding, Source } from "@mye/contracts";
import { Badge } from "@mye/ui";
import { anchorProps } from "../../anchors";

/** Only http(s) URLs become links; anything else (javascript:, data:, relative) is shown as plain text. */
export function safeHref(url: string): string | undefined {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : undefined;
  } catch {
    return undefined;
  }
}

export const fmt = (n: number | null | undefined): string => (typeof n === "number" ? n.toFixed(1) : "n/a");

export const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "x";

const STATUS_TONE = { open: "warn", pass: "good", fail: "crit" } as const;

export function GroundingView({ finding, onOpenSource }: { finding: Finding; onOpenSource?: ((id: number) => void) | undefined }) {
  const g = finding.grounding;
  if (g.kind === "cited") {
    return (
      <p className="rp-grounding" data-kind="cited">
        <Badge>cited</Badge>{" "}
        {g.sourceIds.map((id) =>
          onOpenSource ? (
            <button key={id} type="button" className="rp-link" onClick={() => onOpenSource(id)} aria-label={`Open source ${id}`}>
              [source {id}]
            </button>
          ) : (
            <span key={id}>[source {id}] </span>
          ),
        )}
      </p>
    );
  }
  if (g.kind === "graph") {
    return (
      <p className="rp-grounding" data-kind="graph">
        <Badge tone="accent">graph</Badge> {g.nodeIds.map((n) => (
          <code key={n} className="rp-code">
            {n}
          </code>
        ))}
      </p>
    );
  }
  return (
    <p className="rp-grounding" data-kind="estimate">
      <Badge tone="warn">estimate</Badge> <span>{g.method}</span>
    </p>
  );
}

/** `n` is the finding's index within its persona (anchor `finding:<persona>:<n>`). `anchored=false` skips the anchor (diff lists). */
export function FindingRow({ finding, n, onOpenSource, anchored = true }: { finding: Finding; n: number; onOpenSource?: ((id: number) => void) | undefined; anchored?: boolean }) {
  return (
    <li className="rp-finding" {...(anchored ? anchorProps("finding", finding.persona, n) : {})}>
      <p className="rp-finding-text">{finding.text}</p>
      <p className="rp-meta">
        <span>{finding.persona}</span>
        {finding.markets && finding.markets.length ? <span>markets: {finding.markets.join(", ")}</span> : null}
        {finding.founderInput ? <Badge>founder input</Badge> : null}
      </p>
      <GroundingView finding={finding} onOpenSource={onOpenSource} />
    </li>
  );
}

/** Per-persona running index, in report order. */
export function indexFindings(findings: Finding[]): { finding: Finding; n: number }[] {
  const seen = new Map<string, number>();
  return findings.map((finding) => {
    const n = seen.get(finding.persona) ?? 0;
    seen.set(finding.persona, n + 1);
    return { finding, n };
  });
}

export function SourceRow({ source, anchored = true }: { source: Source; anchored?: boolean }) {
  const href = safeHref(source.url);
  return (
    <li className="rp-source" {...(anchored ? anchorProps("source", source.id) : {})}>
      <p className="rp-finding-text">
        <b>{source.title}</b>
      </p>
      <p className="rp-meta">
        <span>{source.publisher}</span>
        <Badge>{source.kind}</Badge>
        {source.retrievedAt ? <span>retrieved {source.retrievedAt.slice(0, 10)}</span> : null}
      </p>
      {source.quote ? <blockquote className="rp-quote">{source.quote}</blockquote> : null}
      <p className="rp-meta">
        {href ? (
          <a href={href} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
            {source.url}
          </a>
        ) : (
          <span>{source.url}</span>
        )}
      </p>
    </li>
  );
}

export function AssumptionRow({ assumption, anchored = true }: { assumption: Assumption; anchored?: boolean }) {
  return (
    <li className="rp-finding" {...(anchored ? anchorProps("assumption", assumption.id) : {})}>
      <p className="rp-finding-text">
        <b>{assumption.id}</b> {assumption.text}
      </p>
      <p className="rp-meta">
        <Badge tone={STATUS_TONE[assumption.status]}>{assumption.status}</Badge>
        {assumption.testedBy && assumption.testedBy.length ? <span>tested by {assumption.testedBy.join(", ")}</span> : null}
      </p>
    </li>
  );
}
