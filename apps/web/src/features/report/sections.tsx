import type { Assumption, Finding, Source } from "@mye/contracts";
import { Badge, EmptyState, StatusDot, Table, type TableColumn } from "@mye/ui";
import { anchorProps } from "../../anchors";
import { citedBy, domainOf } from "./format";
import { safeHref } from "./parts";

type Indexed = { finding: Finding; n: number };

/** Persona id -> display name (falls back to the id while personas load). */
export type Names = (id: string) => string;

function Grounding({ finding, onOpenSource }: { finding: Finding; onOpenSource: (id: number) => void }) {
  const g = finding.grounding;
  if (g.kind === "cited") {
    return (
      <span className="rp-ground" data-kind="cited">
        <StatusDot tone="good">Cited</StatusDot>
        {g.sourceIds.map((id) => (
          <button key={id} type="button" className="rp-link" onClick={() => onOpenSource(id)} aria-label={`Open source ${id}`}>
            Source {id}
          </button>
        ))}
      </span>
    );
  }
  if (g.kind === "graph") {
    return (
      <span className="rp-ground" data-kind="graph">
        <StatusDot tone="accent">From your profile</StatusDot>
      </span>
    );
  }
  return (
    <span className="rp-ground" data-kind="estimate">
      <StatusDot tone="warn">Estimate</StatusDot>
      <span className="rp-muted">{g.method}</span>
    </span>
  );
}

/** Dense findings list: text, then persona and grounding on one line. Anchors: finding:<persona>:<n>. */
export function FindingsList({
  items,
  names,
  onOpenSource,
  empty,
}: {
  items: Indexed[];
  names: Names;
  onOpenSource: (id: number) => void;
  empty: string;
}) {
  if (items.length === 0) return <EmptyState title={empty} />;
  return (
    <ul className="rp-flist">
      {items.map(({ finding, n }) => (
        <li key={finding.id} className="rp-frow" {...anchorProps("finding", finding.persona, n)}>
          <p className="rp-ftext">{finding.text}</p>
          <p className="rp-fmeta">
            <span className="rp-persona">{names(finding.persona)}</span>
            <Grounding finding={finding} onOpenSource={onOpenSource} />
            {finding.founderInput ? <Badge>Founder input</Badge> : null}
            {finding.markets && finding.markets.length ? <span className="rp-muted">Markets: {finding.markets.join(", ")}</span> : null}
          </p>
        </li>
      ))}
    </ul>
  );
}

export function SourcesTable({ sources, findings, names }: { sources: Source[]; findings: Finding[]; names: Names }) {
  const by = citedBy(findings, sources);
  const columns: TableColumn<Source>[] = [
    {
      id: "title",
      header: "Title",
      rowHeader: true,
      cell: (s) => {
        const href = safeHref(s.url);
        return (
          <div className="rp-src">
            {href ? (
              <a href={href} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
                {s.title}
              </a>
            ) : (
              <span>{s.title}</span>
            )}
            {s.quote ? <blockquote className="rp-quote">{s.quote}</blockquote> : null}
          </div>
        );
      },
    },
    {
      id: "domain",
      header: "Domain",
      cell: (s) => <span className="rp-muted">{domainOf(s.url) || s.publisher}</span>,
      width: "12rem",
    },
    { id: "kind", header: "Type", cell: (s) => s.kind, width: "7rem" },
    {
      id: "cited",
      header: "Cited by",
      cell: (s) => {
        const who = by.get(s.id) ?? [];
        return who.length ? who.map(names).join(", ") : <span className="rp-muted">Not cited</span>;
      },
      width: "12rem",
    },
  ];
  return (
    <Table
      label="Sources"
      columns={columns}
      rows={sources}
      rowKey={(s) => String(s.id)}
      rowProps={(s) => ({ anchor: anchorProps("source", s.id)["data-anchor"] })}
      empty="No sources yet. Sources appear when personas cite research."
    />
  );
}

const STATUS_TONE = { open: "warn", pass: "good", fail: "crit" } as const;

export function AssumptionsTable({ assumptions }: { assumptions: Assumption[] }) {
  const columns: TableColumn<Assumption>[] = [
    {
      id: "text",
      header: "Assumption",
      rowHeader: true,
      cell: (a) => a.text,
    },
    {
      id: "status",
      header: "Status",
      cell: (a) => <StatusDot tone={STATUS_TONE[a.status]}>{a.status}</StatusDot>,
      width: "7rem",
    },
    {
      id: "by",
      header: "Tested by",
      cell: (a) => (a.testedBy && a.testedBy.length ? a.testedBy.join(", ") : <span className="rp-muted">Not tested</span>),
      width: "12rem",
    },
  ];
  return <Table label="Assumptions" columns={columns} rows={assumptions} rowKey={(a) => a.id} rowProps={(a) => ({ anchor: anchorProps("assumption", a.id)["data-anchor"] })} empty="No assumptions yet." />;
}
