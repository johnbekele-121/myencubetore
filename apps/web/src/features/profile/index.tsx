import { useSearchParams } from "react-router-dom";
import { Tabs, type TabItem } from "@mye/ui";
import { anchorProps } from "../../anchors";
import { api as defaultApi, type Api, type Idea, type ProfileScenario } from "../../api/client";
import { useQuery } from "../../state/useQuery";
import { useSetUrlParams, useUrlParam } from "../../state/useUrlState";
import "./profile.css";
import { ContextTab } from "./ContextTab";
import { CoverageTab } from "./CoverageTab";
import { GraphTab } from "./GraphTab";
import { ImportTab } from "./ImportTab";

const MARKETS = ["PL", "US", "UK", "EU", "*"];
const FUNDING = ["bootstrapped", "angel", "vc", "grant"];

function IdeaScenario({ ideas, ideaId, onIdea, scenario, onScenario }: {
  ideas: Idea[];
  ideaId: string | undefined;
  onIdea: (id: string) => void;
  scenario: ProfileScenario;
  onScenario: (s: ProfileScenario) => void;
}) {
  return (
    <div className="grid2 pf-picker">
      <div className="field">
        <label htmlFor="pf-idea">Idea</label>
        <select id="pf-idea" value={ideaId ?? ""} onChange={(e) => onIdea(e.target.value)}>
          {ideas.length === 0 ? <option value="">No ideas yet</option> : null}
          {ideas.map((i) => (
            <option key={i.id} value={i.id}>
              {i.id}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor="pf-market">Market</label>
        <select id="pf-market" value={scenario.market} onChange={(e) => onScenario({ ...scenario, market: e.target.value })}>
          {MARKETS.map((m) => (
            <option key={m} value={m}>
              {m === "*" ? "Any" : m}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor="pf-funding">Funding</label>
        <select id="pf-funding" value={scenario.funding} onChange={(e) => onScenario({ ...scenario, funding: e.target.value })}>
          {FUNDING.map((f) => (
            <option key={f} value={f}>
              {f}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}

export function ProfileScreen({ api }: { api: Api }) {
  const [params] = useSearchParams();
  const setUrl = useSetUrlParams();
  const [rawTab, setTab] = useUrlParam("tab", "import");
  const ideas = useQuery<Idea[]>("ideas", (signal) => api.ideas.list({ signal }));
  const list = ideas.data ?? [];
  const requested = params.get("ideaId") ?? undefined;
  const ideaId = requested ?? list[0]?.id;
  // market and funding live in the URL too (?market=&funding=); unknown values fall back to the defaults
  const marketParam = params.get("market");
  const fundingParam = params.get("funding");
  const scenario: ProfileScenario = {
    market: marketParam !== null && MARKETS.includes(marketParam) ? marketParam : "PL",
    funding: fundingParam !== null && FUNDING.includes(fundingParam) ? fundingParam : "bootstrapped",
  } as ProfileScenario;
  const picker = (
    <IdeaScenario
      ideas={list}
      ideaId={ideaId}
      onIdea={(id) => setUrl({ ideaId: id }, { replace: true })}
      scenario={scenario}
      onScenario={(s) => setUrl({ market: s.market, funding: s.funding }, { replace: true })}
    />
  );

  const items: TabItem[] = [
    { id: "import", label: "Builder profile", tabProps: anchorProps("tab", "profile-import"), content: <ImportTab api={api} /> },
    { id: "graph", label: "Knowledge graph", tabProps: anchorProps("tab", "profile-graph"), content: <GraphTab api={api} /> },
    {
      id: "coverage",
      label: "Coverage plan",
      tabProps: anchorProps("tab", "profile-coverage"),
      content: (
        <div className="pf-stack">
          {picker}
          <CoverageTab api={api} ideaId={ideaId} scenario={scenario} />
        </div>
      ),
    },
    {
      id: "context",
      label: "Agent context",
      tabProps: anchorProps("tab", "profile-context"),
      content: (
        <div className="pf-stack">
          {picker}
          <ContextTab api={api} ideaId={ideaId} scenario={scenario} />
        </div>
      ),
    },
  ];
  const tab = items.some((i) => i.id === rawTab) ? rawTab : "import";
  return (
    <div className="profile">
      <Tabs items={items} label="Builder profile sections" value={tab} onChange={setTab} />
    </div>
  );
}

export default function ProfilePage() {
  return (
    <section aria-labelledby="page-title">
      <h1 id="page-title">Builder profile</h1>
      <ProfileScreen api={defaultApi} />
    </section>
  );
}
