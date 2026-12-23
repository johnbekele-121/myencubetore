import { EmptyState, ErrorState, Skeleton, Stat, StatGroup, StatusDot, Table, type TableColumn } from "@mye/ui";
import { anchorProps } from "../../anchors";
import type { Api, CoverageRow, ProfileCoverage, ProfileGraph, ProfileScenario } from "../../api/client";
import { useQuery } from "../../state/useQuery";
import { humanize, KEYS, seg } from "./common";
import { profileProblem } from "./errors";

const STATUS: Record<CoverageRow["status"], { label: string; tone: "good" | "warn" | "crit" | "neutral" }> = {
  covered: { label: "covered", tone: "good" },
  partial: { label: "partial", tone: "warn" },
  gap: { label: "missing", tone: "crit" },
  unknown: { label: "unknown", tone: "neutral" },
};

const num = (n: unknown): string => (typeof n === "number" && Number.isFinite(n) ? String(Number(n.toFixed(1))) : "—");

/** Founder fit as the header and this tab show it: one decimal, or a dash when the engine returned none. */
export const fitText = (fit: unknown): string => (typeof fit === "number" && Number.isFinite(fit) ? fit.toFixed(1) : "—");

/** Every number is the engine's; this tab only formats. */
export function CoverageTab({ api, ideaId, scenario }: { api: Api; ideaId: string | undefined; scenario: ProfileScenario }) {
  const q = useQuery<ProfileCoverage>(ideaId ? KEYS.coverage(ideaId, scenario.market, scenario.funding) : null, (signal) => api.profile.coverage(ideaId!, scenario, { signal }));
  const graph = useQuery<ProfileGraph>(ideaId ? KEYS.graph : null, (signal) => api.profile.graph({ signal }));
  if (!ideaId) return <EmptyState title="Pick an idea" description="Coverage is computed for one idea at a time." />;
  if (q.loading) return <Skeleton lines={5} />;
  if (!q.data) return <ErrorState title="Could not load coverage" message={profileProblem(q.error).detail} onRetry={q.refetch} />;
  const labels = new Map((graph.data?.nodes ?? []).map((n) => [n.id, n.label]));
  const rows: CoverageRow[] = Array.isArray(q.data.rows) ? q.data.rows : [];
  const fit = fitText(q.data.founderFit);
  const columns: TableColumn<CoverageRow>[] = [
    { id: "cap", header: "Capability", rowHeader: true, cell: (r) => <span {...anchorProps("coverage", seg(r.capability))}>{humanize(r.capability)}</span> },
    { id: "need", header: "Need", numeric: true, cell: (r) => num(r.need) },
    { id: "have", header: "Have", numeric: true, cell: (r) => num(r.have) },
    { id: "status", header: "Status", cell: (r) => { const s = STATUS[r.status] ?? STATUS.unknown; return <StatusDot tone={s.tone}>{s.label}</StatusDot>; } },
    { id: "plan", header: "Plan", cell: (r) => r.plan ?? "—" },
    { id: "via", header: "Evidence", cell: (r) => <span className="pf-text">{r.via?.length ? r.via.map((id) => labels.get(id) ?? "a confirmed fact").join(", ") : "—"}</span> },
  ];
  return (
    <div className="pf-stack">
      <StatGroup>
        <Stat
          label="Founder fit (computed by the graph engine from your confirmed facts)"
          value={
            <span data-testid="founder-fit" {...anchorProps("coverage", "founder-fit")}>
              {fit}
              {fit === "—" ? null : <span className="pf-muted"> / 10</span>}
            </span>
          }
        />
      </StatGroup>
      <section className="pf-block" aria-label="Coverage plan">
        <h3>Coverage plan</h3>
        {rows.length === 0 ? <EmptyState title="No requirements for this idea" /> : <Table columns={columns} rows={rows} rowKey={(r) => r.capability} label="Coverage plan" />}
      </section>
    </div>
  );
}
