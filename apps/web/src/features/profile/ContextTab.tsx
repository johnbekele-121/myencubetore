import { Card, EmptyState, ErrorState, Spinner } from "@mye/ui";
import type { Api, ProfileAgentContext, ProfileScenario } from "../../api/client";
import { useQuery } from "../../state/useQuery";
import { humanize, KEYS } from "./common";
import { profileProblem } from "./errors";

const FINANCE_LABEL: Record<string, string> = {
  ventureCashPerMonthPln: "Cash available for the venture per month (PLN)",
  expensesConfirmed: "Expenses confirmed",
};

/** Shows the API response as returned. Nothing here is derived in the browser. */
export function ContextTab({ api, ideaId, scenario }: { api: Api; ideaId: string | undefined; scenario: ProfileScenario }) {
  const q = useQuery<ProfileAgentContext>(KEYS.context(ideaId, scenario.market, scenario.funding), (signal) => api.profile.agentContext(ideaId, scenario, { signal }));
  if (q.loading) return <Spinner label="Loading agent context" />;
  if (!q.data) return <ErrorState title="Could not load the agent context" message={profileProblem(q.error).detail} onRetry={q.refetch} />;
  const c = q.data;
  const fin = Object.entries(c.financeDerived ?? {});
  const label = new Map(c.nodes.map((n) => [n.id, n.label]));
  const cov = c.coverage;
  return (
    <div className="pf-stack">
      <Card>
        <h3>What personas see</h3>
        <p className="muted">
          This is exactly what agents receive from your profile{ideaId ? ` for ${ideaId}` : ""}: profile-tier facts, numbers derived from private values, and the coverage summary. Private text and style notes are not included.
        </p>
      </Card>
      <Card>
        <h4>Profile facts ({c.nodes.length})</h4>
        {c.nodes.length === 0 ? (
          <EmptyState title="No profile facts yet" />
        ) : (
          <ul className="plain">
            {c.nodes.map((n) => (
              <li key={n.id}>
                {n.label} <span className="muted">{n.type}{n.level !== undefined ? `, level ${n.level}` : ""}</span>
              </li>
            ))}
          </ul>
        )}
        {c.edges.length ? (
          <>
            <h4>Connections ({c.edges.length})</h4>
            <ul className="plain">
              {c.edges.map((e, i) => (
                <li key={i}>
                  {label.get(e.s) ?? e.s} <span className="muted">{e.rel}</span> {label.get(e.t) ?? e.t}
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </Card>
      <Card>
        <h4>Derived finance numbers</h4>
        {fin.length === 0 ? (
          <p className="muted">None. Agents get no money figures unless you confirm a net monthly income.</p>
        ) : (
          <dl className="pf-dl">
            {fin.map(([k, v]) => (
              <div key={k}>
                <dt>{FINANCE_LABEL[k] ?? humanize(k)}</dt>
                <dd>{typeof v === "boolean" ? (v ? "yes" : "no") : String(v)}</dd>
              </div>
            ))}
          </dl>
        )}
      </Card>
      <Card>
        <h4>Coverage context</h4>
        {!cov ? (
          <p className="muted">Pick an idea to include its coverage summary.</p>
        ) : (
          <div className="pf-stack">
            <p>
              Capacity: {cov.capacity.hoursPerWeek} h/week ({cov.capacity.hoursConfirmed ? "confirmed" : "assumed"})
            </p>
            <div>
              <strong>Covered ({cov.covered.length})</strong>
              <ul className="plain">
                {cov.covered.map((x) => (
                  <li key={x.capability}>{humanize(x.capability)}</li>
                ))}
              </ul>
            </div>
            <div>
              <strong>Gaps ({cov.gaps.length})</strong>
              <ul className="plain">
                {cov.gaps.map((x) => (
                  <li key={x.capability}>
                    {humanize(x.capability)} <span className="muted">{x.status === "gap" ? "missing" : x.status}{x.plan ? `, plan: ${x.plan}` : ""}</span>
                  </li>
                ))}
              </ul>
            </div>
            <p>Blocking constraints: {cov.constraints.length}</p>
            <p className="muted">Never used: {cov.neverUsed.join(", ")}</p>
          </div>
        )}
      </Card>
      <details>
        <summary>Raw response</summary>
        <pre className="pf-pre">{JSON.stringify(c, null, 2)}</pre>
      </details>
    </div>
  );
}
