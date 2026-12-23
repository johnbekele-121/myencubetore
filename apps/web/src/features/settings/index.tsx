import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import type { Limits, SearchWrite, TierMap } from "@mye/contracts";
import { Button, ConfirmDialog, ErrorState, PageHeader, Skeleton, useToast } from "@mye/ui";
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
function Sections({ api, view, onDirtyChange }: { api: Api; view: SettingsView; onDirtyChange: (d: boolean) => void }) {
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
  const [discarding, setDiscarding] = useState(false);
  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);
  const discard = () => {
    setTiers(null);
    setLimits(null);
    setSearch(null);
    setErrors([]);
    setDiscarding(false);
  };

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
      <SearchCard current={view.search} value={search} onChange={setSearch} />
      <LimitsCard value={limits} onChange={setLimits} />
      {errors.length ? (
        <ul className="errors" role="alert">
          {errors.map((m, i) => (
            <li key={i}>{m}</li>
          ))}
        </ul>
      ) : null}
      <div className="set-savebar" role="region" aria-label="Save settings" data-dirty={dirty ? "true" : undefined}>
        <span className="set-savebar-text" role="status">
          {dirty ? "Unsaved changes" : "All changes saved"}
        </span>
        <Button variant="secondary" disabled={!dirty || saving} onClick={() => setDiscarding(true)}>
          Discard
        </Button>
        <Button variant="primary" loading={saving} disabled={!dirty} {...anchorProps("btn", "save-settings")} onClick={() => void save()}>
          Save settings
        </Button>
      </div>
      <ConfirmDialog
        open={discarding}
        title="Discard changes?"
        description="Your unsaved edits to tiers, search and limits are lost. Saved settings stay as they are."
        confirmLabel="Discard changes"
        tone="danger"
        onCancel={() => setDiscarding(false)}
        onConfirm={discard}
      />
    </>
  );
}

const SECTIONS = [
  { id: "set-providers", label: "Providers" },
  { id: "set-tiers", label: "Model tiers" },
  { id: "set-search", label: "Search" },
  { id: "set-limits", label: "Budget and limits" },
] as const;

function SubNav() {
  return (
    <nav className="set-nav" aria-label="Settings sections">
      {SECTIONS.map((s) => (
        <button key={s.id} type="button" onClick={() => document.getElementById(s.id)?.scrollIntoView?.({ block: "start" })}>
          {s.label}
        </button>
      ))}
    </nav>
  );
}

export function SettingsScreen({ api, onDirtyChange = noop }: { api: Api; onDirtyChange?: (dirty: boolean) => void }) {
  const q = useQuery<SettingsView>(SETTINGS_KEY, (signal) => api.settings.get({ signal }));
  if (q.loading || (!q.data && !q.error)) {
    return (
      <div className="set-loading" aria-busy="true" aria-label="Loading settings">
        <Skeleton lines={6} />
      </div>
    );
  }
  if (!q.data) {
    return <ErrorState title="Could not load settings" details={errorMessages(q.error)} onRetry={q.refetch} />;
  }
  const view = q.data;
  return (
    <div className="set-layout">
      <SubNav />
      <div className="set-main">
        {q.error ? <ErrorState title="Could not refresh settings" details={errorMessages(q.error)} onRetry={q.refetch} /> : null}
        <Providers api={api} providers={view.providers} />
        <Sections api={api} view={view} onDirtyChange={onDirtyChange} />
      </div>
    </div>
  );
}

const noop = (): void => undefined;

/** Warn before leaving with unsaved edits: tab close/reload (beforeunload) and in-app link clicks (a confirm step). */
function useLeaveGuard(dirty: boolean) {
  const navigate = useNavigate();
  const [target, setTarget] = useState<string | null>(null);
  useEffect(() => {
    if (!dirty) return;
    const onUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as HTMLElement | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || a.target === "_blank" || a.origin !== window.location.origin) return;
      const to = a.pathname + a.search + a.hash;
      if (a.pathname === window.location.pathname && a.search === window.location.search) return;
      e.preventDefault();
      e.stopPropagation();
      setTarget(to);
    };
    window.addEventListener("beforeunload", onUnload);
    document.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("beforeunload", onUnload);
      document.removeEventListener("click", onClick, true);
    };
  }, [dirty]);
  const dialog = (
    <ConfirmDialog
      open={target !== null}
      title="Leave without saving?"
      description="You have unsaved settings changes. If you leave, they are lost."
      confirmLabel="Leave without saving"
      cancelLabel="Stay on this page"
      tone="danger"
      onCancel={() => setTarget(null)}
      onConfirm={() => {
        const to = target;
        setTarget(null);
        if (to) navigate(to);
      }}
    />
  );
  return dialog;
}

export default function SettingsPage() {
  const [dirty, setDirty] = useState(false);
  const guard = useLeaveGuard(dirty);
  return (
    <section className="set" aria-label="Settings">
      <PageHeader title="Settings" description="Model providers, tiers, search and run limits for this workspace." />
      <SettingsScreen api={defaultApi} onDirtyChange={setDirty} />
      {guard}
    </section>
  );
}
