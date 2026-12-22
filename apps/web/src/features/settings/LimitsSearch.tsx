import type { Search, SearchWrite } from "@mye/contracts";
import { Card } from "@mye/ui";

export interface LimitsDraft {
  maxConcurrency: string;
  dailyTokenBudget: string;
  maxRuns: string;
}
export interface SearchDraft {
  backend: SearchWrite["backend"];
  apiKey: string;
}

export function LimitsCard({ value, onChange }: { value: LimitsDraft; onChange: (v: LimitsDraft) => void }) {
  const f = (k: keyof LimitsDraft, label: string, hint: string) => (
    <div className="field">
      <label htmlFor={`lim-${k}`}>{label}</label>
      <input id={`lim-${k}`} inputMode="numeric" value={value[k]} onChange={(e) => onChange({ ...value, [k]: e.target.value })} />
      <span className="hint">{hint}</span>
    </div>
  );
  return (
    <Card title="Limits">
      <div className="grid2">
        {f("maxConcurrency", "Max concurrency", "1 to 20 model calls at once")}
        {f("dailyTokenBudget", "Daily token budget", "0 means unlimited")}
        {f("maxRuns", "Max runs", "1 to 5 runs at once")}
      </div>
    </Card>
  );
}

export function SearchCard({ current, value, onChange }: { current: Search; value: SearchDraft; onChange: (v: SearchDraft) => void }) {
  const needsKey = value.backend === "brave" || value.backend === "tavily";
  return (
    <Card title="Search backend">
      <div className="field">
        <label htmlFor="search-backend">Backend</label>
        <select id="search-backend" value={value.backend} onChange={(e) => onChange({ ...value, backend: e.target.value as SearchDraft["backend"] })}>
          <option value="native">Native (provider search)</option>
          <option value="brave">Brave</option>
          <option value="tavily">Tavily</option>
          <option value="off">Off</option>
        </select>
      </div>
      {needsKey ? (
        <div className="field">
          <label htmlFor="search-key">Search API key</label>
          <input id="search-key" type="password" autoComplete="off" value={value.apiKey} maxLength={512} onChange={(e) => onChange({ ...value, apiKey: e.target.value })} placeholder={current.hasKey ? "Leave empty to keep the stored key" : ""} />
          <span className="hint">{current.hasKey ? `Stored key: •••• ${current.keyLast4 ?? ""}` : "No key stored."}</span>
        </div>
      ) : null}
    </Card>
  );
}
