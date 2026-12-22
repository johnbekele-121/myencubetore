import { Badge, Card, EmptyState, ErrorState, Spinner } from "@mye/ui";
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

/** Every number is the engine's; this tab only formats. */
export function CoverageTab({ api, ideaId, scenario }: { api: Api; ideaId: string | undefined; scenario: ProfileScenario }) {
  const q = useQuery<ProfileCoverage>(ideaId ? KEYS.coverage(ideaId, scenario.market, scenario.funding) : null, (signal) => api.profile.coverage(ideaId!, scenario, { signal }));
  const graph = useQuery<ProfileGraph>(ideaId ? KEYS.graph : null, (signal) => api.profile.graph({ signal }));
  if (!ideaId) return <EmptyState title="Pick an idea" description="Coverage is computed for one idea at a time." />;
  if (q.loading) return <Spinner label="Loading coverage" />;
  if (!q.data) return <ErrorState title="Could not load coverage" message={profileProblem(q.error).detail} onRetry={q.refetch} />;
  const labels = new Map((graph.data?.nodes ?? []).map((n) => [n.id, n.label]));
  const { rows, founderFit } = q.data;
  return (
    <div className="pf-stack">
      <Card>
        <h3>Founder fit</h3>
        <p className="pf-big" data-testid="founder-fit" {...anchorProps("coverage", "founder-fit")}>
          {founderFit.toFixed(1)} <span className="muted">/ 10</span>
        </p>
        <p className="muted">Computed by the graph engine from your confirmed facts.</p>
      </Card>
      <Card>
        <h3>Coverage plan</h3>
        {rows.length === 0 ? (
          <EmptyState title="No requirements for this idea" />
        ) : (
          <div className="pf-scroll">
            <table className="pf-table">
              <thead>
                <tr>
                  <th scope="col">Capability</th>
                  <th scope="col">Need</th>
                  <th scope="col">Have</th>
                  <th scope="col">Status</th>
                  <th scope="col">Plan</th>
                  <th scope="col">Evidence</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const s = STATUS[r.status] ?? STATUS.unknown;
                  return (
                    <tr key={r.capability} {...anchorProps("coverage", seg(r.capability))}>
                      <th scope="row">{humanize(r.capability)}</th>
                      <td>{r.need}</td>
                      <td>{r.have}</td>
                      <td>
                        <Badge tone={s.tone}>{s.label}</Badge>
                      </td>
                      <td>{r.plan ?? "-"}</td>
                      <td>{r.via.length ? r.via.map((id) => labels.get(id) ?? id).join(", ") : "-"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
