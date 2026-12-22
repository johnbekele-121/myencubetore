import { useEffect, useRef, useState } from "react";
import type { Limits, SearchWrite, TierMap } from "@mye/contracts";
import { Button, Card, ErrorState, Spinner, useToast } from "@mye/ui";
import { anchorProps } from "../../anchors";
import { api as defaultApi, type Api, type SettingsView } from "../../api/client";
import { invalidate, useQuery } from "../../state/useQuery";
import "./settings.css";
import { errorMessages } from "./errors";
import { LimitsCard, SearchCard, type LimitsDraft, type SearchDraft } from "./LimitsSearch";
import { Providers, SETTINGS_KEY } from "./Providers";
import { Tiers } from "./Tiers";
import { checkApiKey, parseIntIn } from "./validation";

const limitsDraft = (l: Limits): LimitsDraft => ({
  maxConcurrency: String(l.maxConcurrency ?? 5),
  dailyTokenBudget: String(l.dailyTokenBudget ?? 0),
  maxRuns: String(l.maxRuns ?? 2),
});

/** Tiers, limits and search with one save button. Never remounted: each draft resets only after its own section saved. */
function Sections({ api, view }: { api: Api; view: SettingsView }) {
  const toast = useToast();
  // A null draft means "show the server value". A draft is dropped only after its own section saved.
  const [tiersEdit, setTiers] = useState<TierMap | null>(null);
  const [limitsEdit, setLimits] = useState<LimitsDraft | null>(null);
  const [searchEdit, setSearch] = useState<SearchDraft | null>(null);
  const tiers = tiersEdit ?? view.tiers;
  const limits = limitsEdit ?? limitsDraft(view.limits);
  const search = searchEdit ?? { backend: view.search.backend, apiKey: "" };
  const [errors, setErrors] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);

  const resetPending = useRef(new Set<string>());
  const tiersJson = JSON.stringify(view.tiers);
  const limitsJson = JSON.stringify(view.limits);
  const searchJson = JSON.stringify(view.search);
  useEffect(() => {
    if (resetPending.current.delete("Tiers")) setTiers(null);
  }, [tiersJson]);
  useEffect(() => {
    if (resetPending.current.delete("Limits")) setLimits(null);
  }, [limitsJson]);
  useEffect(() => {
    if (resetPending.current.delete("Search")) setSearch(null);
  }, [searchJson]);

  const tiersDirty = JSON.stringify(tiers) !== JSON.stringify(view.tiers);
  const limitsDirty = JSON.stringify(limits) !== JSON.stringify(limitsDraft(view.limits));
  const searchDirty = search.backend !== view.search.backend || search.apiKey !== "";
  const dirty = tiersDirty || limitsDirty || searchDirty;

  const save = async () => {
    const problems: string[] = [];
    let limitsBody: Limits | undefined;
    if (limitsDirty) {
      const c = parseIntIn(limits.maxConcurrency, 1, 20, "Max concurrency");
      const b = parseIntIn(limits.dailyTokenBudget, 0, undefined, "Daily token budget");
      const r = parseIntIn(limits.maxRuns, 1, 5, "Max runs");
      for (const x of [c, b, r]) if (x.error) problems.push(x.error);
      limitsBody = { maxConcurrency: c.value ?? 5, dailyTokenBudget: b.value ?? 0, maxRuns: r.value ?? 2 };
    }
    if (tiersDirty) {
      for (const n of ["fast", "standard", "deep"] as const) {
        const r = tiers[n];
        if (!r.providerId || !r.model.trim()) problems.push(`The ${n} tier needs a provider and a model.`);
        if (r.fallbacks.some((f) => !f.providerId || !f.model.trim())) problems.push(`Every ${n} fallback needs a provider and a model.`);
      }
    }
    let searchBody: SearchWrite | undefined;
    if (searchDirty) {
      searchBody = { backend: search.backend };
      if (search.backend === "brave" || search.backend === "tavily") {
        if (search.apiKey !== "") {
          const k = checkApiKey(search.apiKey);
          if (k) problems.push(k);
          else searchBody.apiKey = search.apiKey;
        } else if (!view.search.hasKey) problems.push(`An API key is required for ${search.backend}.`);
      }
    }
    setErrors(problems);
    if (problems.length) return;
    setSaving(true);
    const failures: string[] = [];
    const saved: string[] = [];
    const step = async (label: string, fn: () => Promise<unknown>) => {
      try {
        await fn();
        saved.push(label);
      } catch (e) {
        failures.push(...errorMessages(e).map((m) => `${label}: ${m}`));
      }
    };
    if (tiersDirty) await step("Tiers", () => api.settings.putTiers(tiers));
    if (limitsBody) await step("Limits", () => api.settings.putLimits(limitsBody));
    if (searchBody) await step("Search", () => api.settings.putSearch(searchBody));
    // Drop a draft (including the search key) only once its section is stored; failed sections keep theirs.
    // Drafts are dropped when the refetched view arrives (effects below), so nothing flickers back to stale values.
    for (const l of saved) resetPending.current.add(l);
    if (saved.includes("Search")) setSearch((s) => (s ? { ...s, apiKey: "" } : s));
    setSaving(false);
    setErrors(failures);
    if (saved.length) {
      toast.push({ message: `Saved ${saved.join(", ").toLowerCase()}`, tone: "good" });
      invalidate(SETTINGS_KEY);
    }
  };

  return (
    <>
      <Tiers providers={view.providers} tiers={tiers} onChange={setTiers} />
      <LimitsCard value={limits} onChange={setLimits} />
      <SearchCard current={view.search} value={search} onChange={setSearch} />
      {errors.length ? (
        <ul className="errors" role="alert">
          {errors.map((m, i) => (
            <li key={i}>{m}</li>
          ))}
        </ul>
      ) : null}
      <div>
        <Button variant="primary" loading={saving} disabled={!dirty} {...anchorProps("btn", "save-settings")} onClick={() => void save()}>
          Save settings
        </Button>
      </div>
    </>
  );
}

export function SettingsScreen({ api }: { api: Api }) {
  const q = useQuery<SettingsView>(SETTINGS_KEY, (signal) => api.settings.get({ signal }));
  if (q.loading || (!q.data && !q.error)) {
    return (
      <div className="page-loading">
        <Spinner label="Loading settings" />
      </div>
    );
  }
  if (!q.data) {
    return <ErrorState title="Could not load settings" details={errorMessages(q.error)} onRetry={q.refetch} />;
  }
  const view = q.data;
  return (
    <div className="settings">
      {q.error ? <ErrorState title="Could not refresh settings" details={errorMessages(q.error)} onRetry={q.refetch} /> : null}
      <Providers api={api} providers={view.providers} />
      <Sections api={api} view={view} />
    </div>
  );
}

export default function SettingsPage() {
  return (
    <section aria-labelledby="page-title">
      <h1 id="page-title">Settings</h1>
      <SettingsScreen api={defaultApi} />
    </section>
  );
}
