import { useState } from "react";
import type { Provider, ProviderTestResult } from "@mye/contracts";
import { Button, ConfirmDialog, DataList, EmptyState, StatusDot, Table, useToast, type TableColumn } from "@mye/ui";
import { anchorProps } from "../../anchors";
import type { Api } from "../../api/client";
import { invalidate } from "../../state/useQuery";
import { errorMessages } from "./errors";
import { ProviderDialog } from "./ProviderDialog";
import { Section } from "./Section";

export const SETTINGS_KEY = "settings";

type TestState = { pending: true } | { pending: false; result?: ProviderTestResult; errors?: string[] };

const FORMAT: Record<Provider["protocol"], string> = { openai: "OpenAI-compatible", anthropic: "Anthropic" };

const toolSupport = (r: ProviderTestResult): string => {
  const kinds = [...new Set(r.models.map((m) => m.tools))];
  return kinds.length ? kinds.join(", ") : "unknown";
};

function StatusCell({ state }: { state: TestState | undefined }) {
  if (!state) return <StatusDot tone="neutral">Not tested</StatusDot>;
  if (state.pending) return <StatusDot tone="accent" pulse>Testing</StatusDot>;
  if (state.errors) return <StatusDot tone="crit">Test failed</StatusDot>;
  if (state.result?.ok) return <StatusDot tone="good">Connected</StatusDot>;
  return <StatusDot tone="crit">Failed</StatusDot>;
}

function TestResult({ provider, state }: { provider: Provider; state: TestState }) {
  if (state.pending) return <p className="set-muted" role="status">Testing connection to {provider.name}, this can take up to 20 seconds.</p>;
  if (state.errors) return <ul className="errors" role="alert">{state.errors.map((m, i) => <li key={i}>{m}</li>)}</ul>;
  const r = state.result;
  if (!r) return null;
  const ids = r.models.slice(0, 12).map((m) => m.id).join(", ") + (r.models.length > 12 ? ", ..." : "");
  return (
    <div className="set-result" role="status">
      <h3>{provider.name}</h3>
      <div className="set-row">
        <StatusDot tone={r.ok ? "good" : "crit"}>
          <span>{r.ok ? "Connection ok" : `Failed: ${r.error?.code ?? "unknown"}`}</span>
        </StatusDot>
        <span className="set-muted">{r.latencyMs} ms</span>
      </div>
      {!r.ok && r.error ? <span>{r.error.message}</span> : null}
      <DataList
        layout="inline"
        items={[
          { label: "Models found", value: String(r.models.length) },
          { label: "Tool support", value: toolSupport(r) },
          ...(r.models.length ? [{ label: "Models", value: <span className="set-mono">{ids}</span> }] : []),
        ]}
      />
    </div>
  );
}

export function Providers({ api, providers }: { api: Api; providers: Provider[] }) {
  const toast = useToast();
  const [dialog, setDialog] = useState<{ provider?: Provider } | null>(null);
  const [del, setDel] = useState<{ provider: Provider; busy: boolean; errors: string[] } | null>(null);
  const [tests, setTests] = useState<Record<string, TestState>>({});

  const runTest = async (p: Provider) => {
    setTests((t) => ({ ...t, [p.id]: { pending: true } }));
    try {
      const result = await api.settings.testProvider(p.id);
      setTests((t) => ({ ...t, [p.id]: { pending: false, result } }));
      invalidate(SETTINGS_KEY);
    } catch (e) {
      setTests((t) => ({ ...t, [p.id]: { pending: false, errors: errorMessages(e) } }));
    }
  };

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

  const columns: TableColumn<Provider>[] = [
    {
      id: "name",
      header: "Name",
      rowHeader: true,
      cell: (p) => (
        <span className="set-name">
          <span>{p.name}</span>
          {p.origin === "env" ? <span className="set-muted">From environment, read-only</span> : null}
        </span>
      ),
    },
    { id: "format", header: "Format", cell: (p) => FORMAT[p.protocol] ?? p.protocol },
    { id: "url", header: "Base URL", cell: (p) => <span className="set-mono set-url">{p.baseUrl}</span> },
    { id: "key", header: "Key", cell: (p) => <span className="set-mono">{p.hasKey ? `•••• ${p.keyLast4 ?? ""}` : "No key"}</span> },
    { id: "status", header: "Status", cell: (p) => <StatusCell state={tests[p.id]} /> },
    {
      id: "actions",
      header: "Actions",
      cell: (p) => {
        const env = p.origin === "env";
        const pending = tests[p.id]?.pending === true;
        return (
          <span className="set-row set-actions">
            <Button size="sm" loading={pending} {...anchorProps("btn", "test-connection", p.id)} onClick={() => void runTest(p)}>
              Test connection
            </Button>
            <Button size="sm" onClick={() => setDialog({ provider: p })} aria-label={`${env ? "Override" : "Edit"} ${p.name}`}>
              {env ? "Override" : "Edit"}
            </Button>
            {!env ? (
              <Button size="sm" variant="danger" onClick={() => setDel({ provider: p, busy: false, errors: [] })} aria-label={`Delete ${p.name}`}>
                Delete
              </Button>
            ) : null}
          </span>
        );
      },
    },
  ];

  const tested = providers.filter((p) => tests[p.id]);

  return (
    <Section
      id="set-providers"
      title="Providers"
      description="Anthropic or OpenAI-compatible endpoints. Keys are stored by the server and shown only as their last four characters."
      actions={<Button variant="primary" size="sm" onClick={() => setDialog({})}>Add provider</Button>}
    >
      <Table
        stack
        label="Provider list"
        columns={columns}
        rows={providers}
        rowKey={(p) => `${p.origin ?? "saved"}:${p.id}`}
        empty={<EmptyState title="No providers yet" description="Add any Anthropic or OpenAI-compatible endpoint to run due diligence." />}
      />
      {tested.map((p) => (
        <TestResult key={p.id} provider={p} state={tests[p.id] as TestState} />
      ))}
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
      <ConfirmDialog
        open={del !== null}
        tone="danger"
        title="Delete provider"
        description={`Delete ${del?.provider.name ?? ""}? Its stored key is removed too. This cannot be undone.`}
        confirmLabel="Delete provider"
        busy={del?.busy ?? false}
        onCancel={() => setDel(null)}
        onConfirm={() => void confirmDelete()}
      >
        {del?.errors.length ? <ul className="errors" role="alert">{del.errors.map((m, i) => <li key={i}>{m}</li>)}</ul> : null}
      </ConfirmDialog>
    </Section>
  );
}
