import type { Provider, TierMap, TierRef, TierRoute } from "@mye/contracts";
import { Button, Input, Select } from "@mye/ui";
import { Section } from "./Section";

export type TierName = "fast" | "standard" | "deep";
export const TIER_NAMES: TierName[] = ["fast", "standard", "deep"];
const MAX_FALLBACKS = 3;

function RefPicker({ label, providers, value, onChange }: { label: string; providers: Provider[]; value: TierRef; onChange: (v: TierRef) => void }) {
  const prov = providers.find((p) => p.id === value.providerId);
  const ids = (prov?.models ?? []).map((m) => m.id);
  const models = value.model && !ids.includes(value.model) ? [...ids, value.model] : ids;
  const providerIds = providers.some((p) => p.id === value.providerId) ? providers : [...providers, { id: value.providerId, name: value.providerId } as Provider];
  return (
    <div className="set-grid">
      <Select
        aria-label={`${label} provider`}
        value={value.providerId}
        onChange={(e) => {
          const next = providers.find((p) => p.id === e.target.value);
          onChange({ providerId: e.target.value, model: next?.models[0]?.id ?? "" });
        }}
      >
        {providerIds.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </Select>
      {models.length ? (
        <Select aria-label={`${label} model`} value={value.model} onChange={(e) => onChange({ ...value, model: e.target.value })}>
          {models.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </Select>
      ) : (
        <Input aria-label={`${label} model`} value={value.model} placeholder="Model id" onChange={(e) => onChange({ ...value, model: e.target.value })} />
      )}
    </div>
  );
}

export function Tiers({ providers, tiers, onChange }: { providers: Provider[]; tiers: TierMap; onChange: (t: TierMap) => void }) {
  const setRoute = (name: TierName, r: TierRoute) => onChange({ ...tiers, [name]: r });
  return (
    <Section id="set-tiers" title="Model tiers" description={`Each tier maps to a provider and model, with up to ${MAX_FALLBACKS} fallbacks tried in order.`}>
      {TIER_NAMES.map((name) => {
        const route = tiers[name];
        const setFb = (fb: TierRef[]) => setRoute(name, { ...route, fallbacks: fb as TierRoute["fallbacks"] });
        return (
          <div className="set-tier" key={name} role="group" aria-label={`${name} tier`}>
            <h3>{name}</h3>
            <RefPicker label={name} providers={providers} value={route} onChange={(v) => setRoute(name, { ...route, ...v })} />
            {route.fallbacks.map((fb, i) => (
              <div key={i} className="set-fallback">
                <span className="set-sub">Fallback {i + 1}</span>
                <RefPicker label={`${name} fallback ${i + 1}`} providers={providers} value={fb} onChange={(v) => setFb(route.fallbacks.map((x, j) => (j === i ? v : x)))} />
                <div className="set-row">
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={i === 0}
                    aria-label={`Move ${name} fallback ${i + 1} up`}
                    onClick={() => {
                      const l = [...route.fallbacks];
                      [l[i - 1], l[i]] = [l[i] as TierRef, l[i - 1] as TierRef];
                      setFb(l);
                    }}
                  >
                    Up
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={i === route.fallbacks.length - 1}
                    aria-label={`Move ${name} fallback ${i + 1} down`}
                    onClick={() => {
                      const l = [...route.fallbacks];
                      [l[i + 1], l[i]] = [l[i] as TierRef, l[i + 1] as TierRef];
                      setFb(l);
                    }}
                  >
                    Down
                  </Button>
                  <Button size="sm" variant="ghost" aria-label={`Remove ${name} fallback ${i + 1}`} onClick={() => setFb(route.fallbacks.filter((_, j) => j !== i))}>
                    Remove
                  </Button>
                </div>
              </div>
            ))}
            {route.fallbacks.length < MAX_FALLBACKS && providers.length ? (
              <div>
                <Button
                  size="sm"
                  aria-label={`Add fallback for the ${name} tier`}
                  onClick={() => {
                    const p = providers[0] as Provider;
                    setFb([...route.fallbacks, { providerId: p.id, model: p.models[0]?.id ?? "" }]);
                  }}
                >
                  Add fallback
                </Button>
              </div>
            ) : null}
          </div>
        );
      })}
    </Section>
  );
}
