import { useState } from "react";
import type { Provider, ProviderTestResult } from "@mye/contracts";
import { Badge, Button, Card, Dialog, useToast } from "@mye/ui";
import { anchorProps } from "../../anchors";
import type { Api } from "../../api/client";
import { invalidate } from "../../state/useQuery";
import { errorMessages } from "./errors";
import { ProviderDialog } from "./ProviderDialog";

export const SETTINGS_KEY = "settings";

type TestState = { pending: true } | { pending: false; result?: ProviderTestResult; errors?: string[] };

const toolSupport = (r: ProviderTestResult): string => {
  const kinds = [...new Set(r.models.map((m) => m.tools))];
  return kinds.length ? kinds.join(", ") : "unknown";
};

function TestResult({ state }: { state: TestState }) {
  if (state.pending) return <p className="muted" role="status">Testing connection, this can take up to 20 seconds.</p>;
  if (state.errors) return <ul className="errors" role="alert">{state.errors.map((m, i) => <li key={i}>{m}</li>)}</ul>;
  const r = state.result;
  if (!r) return null;
  return (
    <div className="result" role="status">
      <div className="row">
        <Badge tone={r.ok ? "good" : "crit"}>{r.ok ? "Connection ok" : `Failed: ${r.error?.code ?? "unknown"}`}</Badge>
        <span className="muted">{r.latencyMs} ms</span>
      </div>
      {!r.ok && r.error ? <span>{r.error.message}</span> : null}
      <span>Models found: {r.models.length}</span>
      <span>Tool support: {toolSupport(r)}</span>
      {r.models.length ? <span className="mono">{r.models.slice(0, 12).map((m) => m.id).join(", ")}{r.models.length > 12 ? ", ..." : ""}</span> : null}
    </div>
  );
}

function ProviderRow({ api, p, onEdit, onDelete }: { api: Api; p: Provider; onEdit: () => void; onDelete: () => void }) {
  const [test, setTest] = useState<TestState | null>(null);
  const pending = test?.pending === true;
  const run = async () => {
    setTest({ pending: true });
    try {
      const result = await api.settings.testProvider(p.id);
      setTest({ pending: false, result });
      invalidate(SETTINGS_KEY);
    } catch (e) {
      setTest({ pending: false, errors: errorMessages(e) });
    }
  };
  const env = p.origin === "env";
  return (
    <li className="prov" style={{ listStyle: "none" }}>
      <div className="row between">
        <h4>{p.name}</h4>
        <div className="row">
          <Badge tone={env ? "neutral" : "accent"}>{env ? "from environment" : "saved"}</Badge>
          <Badge>{p.protocol}</Badge>
        </div>
      </div>
      <span className="mono">{p.baseUrl}</span>
      <span className="muted">{p.hasKey ? `•••• ${p.keyLast4 ?? ""}` : "no key"}</span>
      <div className="row">
        <Button size="sm" loading={pending} {...anchorProps("btn", "test-connection", p.id)} onClick={() => void run()}>
          Test connection
        </Button>
        <Button size="sm" onClick={onEdit} aria-label={`${env ? "Override" : "Edit"} ${p.name}`}>
          {env ? "Override" : "Edit"}
        </Button>
        {!env ? (
          <Button size="sm" variant="danger" onClick={onDelete} aria-label={`Delete ${p.name}`}>
            Delete
          </Button>
        ) : null}
      </div>
      {env ? <span className="muted">Read-only. Editing creates a saved override.</span> : null}
      {test ? <TestResult state={test} /> : null}
    </li>
  );
}

export function Providers({ api, providers }: { api: Api; providers: Provider[] }) {
  const toast = useToast();
  const [dialog, setDialog] = useState<{ provider?: Provider } | null>(null);
  const [del, setDel] = useState<{ provider: Provider; busy: boolean; errors: string[] } | null>(null);

  const confirmDelete = async () => {
    if (!del) return;
    setDel({ ...del, busy: true, errors: [] });
    try {
      await api.settings.deleteProvider(del.provider.id);
      toast.push({ message: `Deleted ${del.provider.name}`, tone: "good" });
      setDel(null);
      invalidate(SETTINGS_KEY);
    } catch (e) {
      setDel({ ...del, busy: false, errors: errorMessages(e) });
    }
  };

  return (
    <Card title="Model providers" actions={<Button variant="primary" size="sm" onClick={() => setDialog({})}>Add provider</Button>}>
      {providers.length === 0 ? <p className="muted">No providers yet. Add any Anthropic or OpenAI-compatible endpoint.</p> : null}
      <ul style={{ margin: 0, padding: 0 }} aria-label="Providers">
        {providers.map((p) => (
          <ProviderRow key={`${p.origin ?? "saved"}:${p.id}`} api={api} p={p} onEdit={() => setDialog({ provider: p })} onDelete={() => setDel({ provider: p, busy: false, errors: [] })} />
        ))}
      </ul>
      {dialog ? (
        <ProviderDialog
          api={api}
          provider={dialog.provider}
          onClose={() => setDialog(null)}
          onSaved={(id, created) => {
            setDialog(null);
            toast.push({ message: created ? `Added provider ${id}` : `Saved provider ${id}`, tone: "good" });
            invalidate(SETTINGS_KEY);
          }}
        />
      ) : null}
      <Dialog
        open={del !== null}
        onClose={() => setDel(null)}
        dismissOnBackdrop={false}
        title="Delete provider"
        footer={
          <>
            <Button variant="ghost" onClick={() => setDel(null)}>Cancel</Button>
            <Button variant="danger" loading={del?.busy ?? false} onClick={() => void confirmDelete()}>Delete</Button>
          </>
        }
      >
        <p>Delete {del?.provider.name}? Its stored key is removed too.</p>
        {del?.errors.length ? <ul className="errors" role="alert">{del.errors.map((m, i) => <li key={i}>{m}</li>)}</ul> : null}
      </Dialog>
    </Card>
  );
}
