import type { Search, SearchWrite } from "@mye/contracts";
import { Field, Input, Select } from "@mye/ui";
import { Section } from "./Section";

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
    <Field label={label} hint={hint}>
      <Input id={`lim-${k}`} inputMode="numeric" value={value[k]} onChange={(e) => onChange({ ...value, [k]: e.target.value })} />
    </Field>
  );
  return (
    <Section id="set-limits" title="Budget and limits" description="How much a run may spend and how many calls run at once.">
      <div className="set-grid">
        {f("maxConcurrency", "Max concurrency", "1 to 20 model calls at once")}
        {f("dailyTokenBudget", "Daily token budget", "0 means unlimited")}
        {f("maxRuns", "Max runs", "1 to 5 runs at once")}
      </div>
    </Section>
  );
}

export function SearchCard({ current, value, onChange }: { current: Search; value: SearchDraft; onChange: (v: SearchDraft) => void }) {
  const needsKey = value.backend === "brave" || value.backend === "tavily";
  return (
    <Section id="set-search" title="Search" description="Where agents look up sources for cited findings.">
      <div className="set-grid">
        <Field label="Backend">
          <Select id="search-backend" value={value.backend} onChange={(e) => onChange({ ...value, backend: e.target.value as SearchDraft["backend"] })}>
            <option value="native">Native (provider search)</option>
            <option value="brave">Brave</option>
            <option value="tavily">Tavily</option>
            <option value="off">Off</option>
          </Select>
        </Field>
        {needsKey ? (
          <Field label="Search API key" hint={current.hasKey ? `Stored key: •••• ${current.keyLast4 ?? ""}` : "No key stored."}>
            <Input
              id="search-key"
              type="password"
              autoComplete="off"
              value={value.apiKey}
              maxLength={512}
              onChange={(e) => onChange({ ...value, apiKey: e.target.value })}
              placeholder={current.hasKey ? "Leave empty to keep the stored key" : ""}
            />
          </Field>
        ) : null}
      </div>
    </Section>
  );
}
