import { useState } from "react";
import type { ModelInfo, Provider, ProviderWrite } from "@mye/contracts";
import { Button, Dialog } from "@mye/ui";
import type { Api } from "../../api/client";
import { errorMessages } from "./errors";
import { checkApiKey, checkBaseUrl, HEADER_NAME_RE, HEADER_VALUE_RE, ID_RE, parsePrice } from "./validation";

interface ModelRow {
  id: string;
  priceIn: string;
  priceOut: string;
  base: ModelInfo | null;
}
interface HeaderRow {
  name: string;
  value: string;
}

const toRows = (p?: Provider): ModelRow[] =>
  (p?.models ?? []).map((m) => ({ id: m.id, priceIn: m.priceIn === undefined ? "" : String(m.priceIn), priceOut: m.priceOut === undefined ? "" : String(m.priceOut), base: m }));

export interface ProviderDialogProps {
  api: Api;
  /** undefined: add. */
  provider?: Provider | undefined;
  onClose: () => void;
  onSaved: (id: string, created: boolean) => void;
}

/** Add/edit form. The API key (and header values) live only in this component's state and die with it on close. */
export function ProviderDialog({ api, provider, onClose, onSaved }: ProviderDialogProps) {
  const editing = provider !== undefined;
  const fromEnv = provider?.origin === "env";
  const [id, setId] = useState(provider?.id ?? "");
  const [name, setName] = useState(provider?.name ?? "");
  const [protocol, setProtocol] = useState<Provider["protocol"]>(provider?.protocol ?? "openai");
  const [baseUrl, setBaseUrl] = useState(provider?.baseUrl ?? "");
  const [apiKey, setApiKey] = useState("");
  const [headers, setHeaders] = useState<HeaderRow[]>([]);
  const [models, setModels] = useState<ModelRow[]>(() => toRows(provider));
  const [toolMode, setToolMode] = useState<Provider["toolMode"]>(provider?.toolMode ?? "auto");
  const [errors, setErrors] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);

  const validate = (): string[] => {
    const out: string[] = [];
    if (!editing && !ID_RE.test(id)) out.push("ID must be 2 to 32 characters: lowercase letters, digits and dashes.");
    if (name.trim().length < 1 || name.length > 80) out.push("Name is required (max 80 characters).");
    const u = checkBaseUrl(baseUrl.trim());
    if (u) out.push(u);
    if (apiKey !== "") {
      const k = checkApiKey(apiKey);
      if (k) out.push(k);
    }
    const names = new Set<string>();
    for (const h of headers) {
      if (!HEADER_NAME_RE.test(h.name)) out.push("Header names use letters, digits and dashes (max 64).");
      else if (names.has(h.name.toLowerCase())) out.push("Header names must be unique.");
      names.add(h.name.toLowerCase());
      if (!HEADER_VALUE_RE.test(h.value) || h.value.length > 2048) out.push(`Header ${h.name || "value"} needs a printable ASCII value.`);
    }
    if (headers.length > 10) out.push("At most 10 headers.");
    const seen = new Set<string>();
    for (const m of models) {
      if (m.id.trim() === "" || m.id.length > 200) out.push("Every model needs an id (max 200 characters).");
      if (seen.has(m.id)) out.push(`Duplicate model id ${m.id}.`);
      seen.add(m.id);
      for (const p of [m.priceIn, m.priceOut]) {
        const r = parsePrice(p);
        if (r.error) out.push(r.error);
      }
    }
    if (models.length > 500) out.push("At most 500 models.");
    return [...new Set(out)];
  };

  const submit = async () => {
    const problems = validate();
    setErrors(problems);
    if (problems.length) return;
    const body: ProviderWrite = {
      id: provider?.id ?? id,
      name: name.trim(),
      protocol,
      baseUrl: baseUrl.trim(),
      toolMode,
      models: models.map((m): ModelInfo => {
        const pin = parsePrice(m.priceIn).value;
        const pout = parsePrice(m.priceOut).value;
        return {
          id: m.id.trim(),
          tools: m.base?.tools ?? "unknown",
          streaming: m.base?.streaming ?? true,
          ...(m.base?.label ? { label: m.base.label } : {}),
          ...(pin !== undefined ? { priceIn: pin } : {}),
          ...(pout !== undefined ? { priceOut: pout } : {}),
        };
      }),
    };
    if (apiKey !== "") body.apiKey = apiKey;
    if (headers.length) body.headers = Object.fromEntries(headers.map((h) => [h.name, h.value]));
    setSaving(true);
    try {
      if (editing) await api.settings.updateProvider(body.id, body);
      else await api.settings.createProvider(body);
      setApiKey("");
      setHeaders([]);
      onSaved(body.id, !editing);
    } catch (e) {
      setErrors(errorMessages(e));
      setSaving(false);
    }
  };

  const setModel = (i: number, patch: Partial<ModelRow>) => setModels((l) => l.map((m, j) => (j === i ? { ...m, ...patch } : m)));

  return (
    <Dialog
      open
      onClose={saving ? () => {} : onClose}
      dismissOnBackdrop={false}
      title={editing ? `Edit provider ${provider.name}` : "Add provider"}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button variant="primary" loading={saving} onClick={() => void submit()}>
            Save provider
          </Button>
        </>
      }
    >
      <form
        className="dialog-scroll"
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        {errors.length ? (
          <ul className="errors" role="alert">
            {errors.map((m, i) => (
              <li key={i}>{m}</li>
            ))}
          </ul>
        ) : null}
        {fromEnv ? <p className="muted">This provider comes from the environment. Saving creates a saved override; the environment key is not copied, so enter a key if it needs one.</p> : null}
        <div className="grid2">
          <div className="field">
            <label htmlFor="prov-name">Name</label>
            <input id="prov-name" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
          </div>
          {!editing ? (
            <div className="field">
              <label htmlFor="prov-id">ID</label>
              <input id="prov-id" value={id} maxLength={32} onChange={(e) => setId(e.target.value)} autoCapitalize="none" spellCheck={false} />
            </div>
          ) : null}
        </div>
        <div className="field">
          <label htmlFor="prov-protocol">Protocol</label>
          <select id="prov-protocol" value={protocol} onChange={(e) => setProtocol(e.target.value as Provider["protocol"])}>
            <option value="openai">OpenAI-compatible</option>
            <option value="anthropic">Anthropic</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="prov-url">Base URL</label>
          <input id="prov-url" type="url" value={baseUrl} maxLength={300} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://llm.example.com/v1" spellCheck={false} />
          <span className="hint">https, or http only for localhost.</span>
        </div>
        <div className="field">
          <label htmlFor="prov-key">API key</label>
          <input id="prov-key" type="password" autoComplete="off" value={apiKey} maxLength={512} onChange={(e) => setApiKey(e.target.value)} placeholder={editing ? "Leave empty to keep the stored key" : ""} />
          <span className="hint">
            {editing && provider.hasKey ? `Stored key: •••• ${provider.keyLast4 ?? ""}. ` : ""}Re-enter the key when you change the URL or protocol.
          </span>
        </div>
        <div className="field">
          <span className="lbl">Headers (optional)</span>
          {editing && provider.headers?.length ? <span className="hint">Existing headers: {provider.headers.join(", ")}. Add rows only to replace all of them; leave empty to keep them.</span> : null}
          {headers.map((h, i) => (
            <div className="subrow" key={i} style={{ gridTemplateColumns: "1fr 1fr auto" }}>
              <input aria-label={`Header ${i + 1} name`} value={h.name} onChange={(e) => setHeaders((l) => l.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
              <input aria-label={`Header ${i + 1} value`} type="password" autoComplete="off" value={h.value} onChange={(e) => setHeaders((l) => l.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))} />
              <Button size="sm" variant="ghost" aria-label={`Remove header ${i + 1}`} onClick={() => setHeaders((l) => l.filter((_, j) => j !== i))}>
                Remove
              </Button>
            </div>
          ))}
          {headers.length < 10 ? (
            <div>
              <Button size="sm" onClick={() => setHeaders((l) => [...l, { name: "", value: "" }])}>
                Add header
              </Button>
            </div>
          ) : null}
        </div>
        <div className="field">
          <span className="lbl">Models (price in USD per million tokens)</span>
          {models.map((m, i) => (
            <div className="subrow" key={i}>
              <input aria-label={`Model ${i + 1} id`} value={m.id} onChange={(e) => setModel(i, { id: e.target.value })} placeholder="model id" spellCheck={false} />
              <input aria-label={`Model ${i + 1} input price`} inputMode="decimal" value={m.priceIn} onChange={(e) => setModel(i, { priceIn: e.target.value })} placeholder="input price" />
              <input aria-label={`Model ${i + 1} output price`} inputMode="decimal" value={m.priceOut} onChange={(e) => setModel(i, { priceOut: e.target.value })} placeholder="output price" />
              <Button size="sm" variant="ghost" aria-label={`Remove model ${i + 1}`} onClick={() => setModels((l) => l.filter((_, j) => j !== i))}>
                Remove
              </Button>
            </div>
          ))}
          <div>
            <Button size="sm" onClick={() => setModels((l) => [...l, { id: "", priceIn: "", priceOut: "", base: null }])}>
              Add model
            </Button>
          </div>
        </div>
        <div className="field">
          <label htmlFor="prov-tools">Tool mode</label>
          <select id="prov-tools" value={toolMode} onChange={(e) => setToolMode(e.target.value as Provider["toolMode"])}>
            <option value="auto">Auto</option>
            <option value="native">Native tool calls</option>
            <option value="json">JSON in text</option>
          </select>
        </div>
      </form>
    </Dialog>
  );
}
