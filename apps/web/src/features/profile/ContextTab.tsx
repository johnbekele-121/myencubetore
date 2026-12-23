import { EmptyState, ErrorState, Skeleton } from "@mye/ui";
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
  if (q.loading) return <Skeleton lines={5} />;
  if (!q.data) return <ErrorState title="Could not load the agent context" message={profileProblem(q.error).detail} onRetry={q.refetch} />;
  const c = q.data;
  const fin = Object.entries(c.financeDerived ?? {});
  const label = new Map(c.nodes.map((n) => [n.id, n.label]));
  const cov = c.coverage;
  return (
    <div className="pf-stack">
      <section className="pf-block">
        <h3>What personas see</h3>
        <p className="pf-muted">
          This is exactly what agents receive from your profile for this idea: profile-tier facts, numbers derived from private values, and the coverage summary. Private text and style notes are not included.
        </p>
      </section>
      <section className="pf-block">
        <h3>Profile facts ({c.nodes.length})</h3>
        {c.nodes.length === 0 ? (
          <EmptyState title="No profile facts yet" />
        ) : (
          <ul className="plain">
            {c.nodes.map((n) => (
              <li key={n.id}>
                {n.label} <span className="pf-muted">{n.type}{n.level !== undefined ? `, level ${n.level}` : ""}</span>
              </li>
            ))}
          </ul>
        )}
        {c.edges.length ? (
          <>
            <h3>Connections ({c.edges.length})</h3>
            <ul className="plain">
              {c.edges.map((e, i) => (
                <li key={i}>
                  {label.get(e.s) ?? e.s} <span className="pf-muted">{e.rel}</span> {label.get(e.t) ?? e.t}
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </section>
      <section className="pf-block">
        <h3>Derived finance numbers</h3>
        {fin.length === 0 ? (
          <p className="pf-muted">None. Agents get no money figures unless you confirm a net monthly income.</p>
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
      </section>
      <section className="pf-block">
        <h3>Coverage context</h3>
        {!cov ? (
          <p className="pf-muted">Pick an idea to include its coverage summary.</p>
        ) : (
          <div className="pf-stack">
            <p>
              Capacity: {cov.capacity.hoursPerWeek} h/week ({cov.capacity.hoursConfirmed ? "confirmed" : "assumed"})
            </p>
            <div>
              <h4>Covered ({cov.covered.length})</h4>
              <ul className="plain">
                {cov.covered.map((x) => (
                  <li key={x.capability}>{humanize(x.capability)}</li>
                ))}
              </ul>
            </div>
            <div>
              <h4>Gaps ({cov.gaps.length})</h4>
              <ul className="plain">
                {cov.gaps.map((x) => (
                  <li key={x.capability}>
                    {humanize(x.capability)} <span className="pf-muted">{x.status === "gap" ? "missing" : x.status}{x.plan ? `, plan: ${x.plan}` : ""}</span>
                  </li>
                ))}
              </ul>
            </div>
            <p>Blocking constraints: {cov.constraints.length}</p>
            <p className="pf-muted">Never used: {cov.neverUsed.join(", ")}</p>
          </div>
        )}
      </section>
      <details>
        <summary>Raw response</summary>
        <pre className="pf-pre">{JSON.stringify(c, null, 2)}</pre>
      </details>
    </div>
  );
}
