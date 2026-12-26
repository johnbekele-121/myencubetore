import { useEffect } from "react";
import { useSearchParams } from "react-router-dom";
import { PageHeader, Field, Select, Stat, StatGroup, Tabs, type TabItem } from "@mye/ui";
import { anchorProps } from "../../anchors";
import { api as defaultApi, type Api, type Idea, type ProfileCoverage, type ProfileFacts, type ProfileScenario } from "../../api/client";
import { ideaTitle } from "../../lib/idea";
import { useOpenQuestions } from "../../state/profileQuestions";
import { useQuery } from "../../state/useQuery";
import { useSetUrlParams, useUrlParam } from "../../state/useUrlState";
import "./profile.css";
import { ContextTab } from "./ContextTab";
import { CoverageTab, fitText } from "./CoverageTab";
import { FactsTab } from "./FactsTab";
import { GraphTab } from "./GraphTab";
import { ImportTab } from "./ImportTab";
import { KEYS } from "./common";
import { QuestionsTab } from "./QuestionsTab";

const MARKETS = ["PL", "US", "UK", "EU", "*"];
const FUNDING = ["bootstrapped", "angel", "vc", "grant"];
const TABS = ["facts", "questions", "import", "graph", "coverage", "context"];

const ideaLabel = (i: Idea): string => ideaTitle(i, 60);

function IdeaScenario({ ideas, ideaId, onIdea, scenario, onScenario }: {
  ideas: Idea[];
  ideaId: string | undefined;
  onIdea: (id: string) => void;
  scenario: ProfileScenario;
  onScenario: (s: ProfileScenario) => void;
}) {
  return (
    <div className="pf-picker">
      <Field label="Idea">
        <Select id="pf-idea" value={ideaId ?? ""} onChange={(e) => onIdea(e.target.value)}>
          {ideas.length === 0 ? <option value="">No ideas yet</option> : null}
          {ideas.map((i) => (
            <option key={i.id} value={i.id}>
              {ideaLabel(i)}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="Market">
        <Select id="pf-market" value={scenario.market} onChange={(e) => onScenario({ ...scenario, market: e.target.value })}>
          {MARKETS.map((m) => (
            <option key={m} value={m}>
              {m === "*" ? "Any" : m}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="Funding">
        <Select id="pf-funding" value={scenario.funding} onChange={(e) => onScenario({ ...scenario, funding: e.target.value })}>
          {FUNDING.map((f) => (
            <option key={f} value={f}>
              {f}
            </option>
          ))}
        </Select>
      </Field>
    </div>
  );
}

export function ProfileScreen({ api }: { api: Api }) {
  const [params] = useSearchParams();
  const setUrl = useSetUrlParams();
  const [rawTab, setTab] = useUrlParam("tab", "facts");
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

  // header stats share their queries (and cache) with the tabs
  const facts = useQuery<ProfileFacts>(KEYS.facts, (signal) => api.profile.facts(undefined, { signal }));
  const coverage = useQuery<ProfileCoverage>(ideaId ? KEYS.coverage(ideaId, scenario.market, scenario.funding) : null, (signal) => api.profile.coverage(ideaId!, scenario, { signal }));
  const openQs = useOpenQuestions(api);
  const openQuestions = openQs.data?.open ?? 0;
  // the count may be stale after an import finished elsewhere: read it again on arrival (joins a fetch already in flight)
  const refetchOpen = openQs.refetch;
  useEffect(() => {
    refetchOpen();
  }, [refetchOpen]);
  const all = facts.data?.facts;
  const confirmed = all ? all.filter((f) => f.status === "confirmed").length : undefined;
  const pending = all ? all.filter((f) => f.status === "pending").length : undefined;
  const fit = fitText(coverage.data?.founderFit);

  const picker = (
    <IdeaScenario
      ideas={list}
      ideaId={ideaId}
      onIdea={(id) => setUrl({ ideaId: id }, { replace: true })}
      scenario={scenario}
      onScenario={(s) => setUrl({ market: s.market, funding: s.funding }, { replace: true })}
    />
  );

  const questionsTab: TabItem = {
    id: "questions",
    label: openQuestions > 0 ? `Needs your input (${openQuestions})` : "Needs your input",
    tabProps: anchorProps("tab", "profile-questions"),
    content: <QuestionsTab api={api} />,
  };
  const rest: TabItem[] = [
    { id: "facts", label: "Facts", tabProps: anchorProps("tab", "profile-facts"), content: <FactsTab api={api} /> },
    { id: "import", label: "Import", tabProps: anchorProps("tab", "profile-import"), content: <ImportTab api={api} /> },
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
  // first in reading order while something waits for an answer, otherwise after the facts
  const items: TabItem[] = openQuestions > 0 ? [questionsTab, ...rest] : [rest[0]!, questionsTab, ...rest.slice(1)];
  const tab = TABS.includes(rawTab) ? rawTab : "facts";
  return (
    <div className="profile">
      <PageHeader title="Builder profile" description="The facts agents may use about you, what you imported and how well they cover the idea." />
      <StatGroup>
        <Stat label="Confirmed facts" value={confirmed ?? "—"} />
        <Stat label="Pending review" value={pending ?? "—"} />
        <Stat label="Founder fit (out of 10)" value={fit} />
      </StatGroup>
      <Tabs items={items} label="Builder profile sections" value={tab} onChange={setTab} />
    </div>
  );
}

export default function ProfilePage() {
  return (
    <section aria-label="Builder profile page">
      <ProfileScreen api={defaultApi} />
    </section>
  );
}
