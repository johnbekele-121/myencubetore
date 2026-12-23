import { useEffect, useMemo, useState } from "react";
import { Button, ConfirmDialog, EmptyState, ErrorState, Field, Input, Select, Skeleton, StatusDot, Table, Textarea, useToast, type TableColumn } from "@mye/ui";
import { anchorProps } from "../../anchors";
import type { Api, ProfileFact, ProfileFacts } from "../../api/client";
import { invalidatePrefix, useQuery } from "../../state/useQuery";
import { KEYS, PAGE_SIZE, Pager, ProblemView, seg, TierBadge } from "./common";
import { profileProblem } from "./errors";

const MAX_MERGE_CHARS = 300;

type StatusFilter = "all" | "pending" | "confirmed";

export function FactsTab({ api }: { api: Api }) {
  const toast = useToast();
  const facts = useQuery<ProfileFacts>(KEYS.facts, (signal) => api.profile.facts(undefined, { signal }));
  const all = useMemo(() => facts.data?.facts ?? [], [facts.data]);

  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<StatusFilter>("all");
  const [type, setType] = useState("all");
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [mergeText, setMergeText] = useState<string | null>(null);
  const [merging, setMerging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<string[] | null>(null);
  const [problem, setProblem] = useState<unknown>(null);

  const types = useMemo(() => [...new Set(all.map((f) => f.nodeType))].sort(), [all]);
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const rows = all.filter((f) => (status === "all" || f.status === status) && (type === "all" || f.nodeType === type) && (q === "" || f.text.toLowerCase().includes(q)));
    // pending first: they are the ones waiting for a decision
    return [...rows].sort((a, b) => Number(b.status === "pending") - Number(a.status === "pending"));
  }, [all, search, status, type]);
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const current = Math.min(page, pages);
  const visible = filtered.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);
  const pendingVisible = visible.filter((f) => f.status === "pending");

  // keep the selection to facts that still exist and are pending
  const pendingKey = all.filter((f) => f.status === "pending").map((f) => f.id).join(",");
  useEffect(() => {
    const live = new Set(pendingKey.split(",").filter(Boolean));
    setSelected((s) => (s.size && [...s].some((id) => !live.has(id)) ? new Set([...s].filter((id) => live.has(id))) : s));
  }, [pendingKey]);

  const counts = { pending: all.filter((f) => f.status === "pending").length, confirmed: all.filter((f) => f.status === "confirmed").length };
  const chosen = all.filter((f) => selected.has(f.id) && f.status === "pending");
  const toggle = (id: string, on: boolean) =>
    setSelected((s) => {
      const n = new Set(s);
      if (on) n.add(id);
      else n.delete(id);
      return n;
    });
  const resetPage = () => setPage(1);

  async function run(ids: string[], fn: (id: string) => Promise<unknown>, done: string) {
    setBusy(true);
    setProblem(null);
    try {
      for (const id of ids) await fn(id);
      toast.push({ message: done, tone: "good" });
    } catch (e) {
      setProblem(e);
    } finally {
      setBusy(false);
      setSelected(new Set());
      invalidatePrefix("profile:");
    }
  }

  async function runMerge() {
    if (mergeText === null) return;
    setMerging(true);
    setProblem(null);
    try {
      await api.profile.merge([...selected], mergeText.trim());
      toast.push({ message: "Facts merged", tone: "good" });
      setSelected(new Set());
      setMergeText(null);
      invalidatePrefix("profile:");
    } catch (e) {
      setProblem(e);
    } finally {
      setMerging(false);
    }
  }

  async function confirmRemove() {
    const ids = removing ?? [];
    await run(ids, (id) => api.profile.remove(id), ids.length === 1 ? "Fact removed" : `${ids.length} facts removed`);
    setRemoving(null);
  }

  if (facts.loading) return <Skeleton lines={6} />;
  if (!facts.data) return <ErrorState title="Could not load facts" message={profileProblem(facts.error).detail} onRetry={facts.refetch} />;

  const columns: TableColumn<ProfileFact>[] = [
    {
      id: "pick",
      width: "3rem",
      header: (
        <label className="pf-check">
          <input
            type="checkbox"
            aria-label="Select all pending facts on this page"
            disabled={pendingVisible.length === 0}
            checked={pendingVisible.length > 0 && pendingVisible.every((f) => selected.has(f.id))}
            onChange={(e) => setSelected((s) => {
              const n = new Set(s);
              for (const f of pendingVisible) e.target.checked ? n.add(f.id) : n.delete(f.id);
              return n;
            })}
          />
        </label>
      ),
      cell: (f) =>
        f.status === "pending" ? (
          <label className="pf-check">
            <input type="checkbox" checked={selected.has(f.id)} onChange={(e) => toggle(f.id, e.target.checked)} aria-label={`Select for merge: ${f.text}`} />
          </label>
        ) : null,
    },
    {
      id: "text",
      header: "Fact",
      rowHeader: true,
      cell: (f) => (
        <span className="pf-text">
          {f.text}
          {f.tier === "private" ? <span className="pf-muted">Agents only get derived numbers.</span> : null}
        </span>
      ),
    },
    { id: "type", header: "Type", cell: (f) => f.nodeType },
    { id: "tier", header: "Tier", cell: (f) => <TierBadge tier={f.tier} /> },
    { id: "conf", header: "Confidence", cell: (f) => f.confidence },
    { id: "source", header: "Source", cell: (f) => f.source },
    { id: "status", header: "Status", cell: (f) => <StatusDot tone={f.status === "confirmed" ? "good" : "warn"}>{f.status === "confirmed" ? "Confirmed" : "Pending"}</StatusDot> },
    {
      id: "actions",
      header: "Actions",
      cell: (f) => {
        const id = seg(f.id);
        return (
          <span className="pf-actions">
            {f.status === "pending" ? (
              <Button size="sm" variant="primary" disabled={busy} aria-label={`Confirm: ${f.text}`} onClick={() => void run([f.id], (x) => api.profile.confirm(x), "Fact confirmed")} {...anchorProps("btn", "confirm-fact", id)}>
                Confirm
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" disabled={busy} aria-label={`Remove: ${f.text}`} onClick={() => setRemoving([f.id])} {...anchorProps("btn", "remove-fact", id)}>
              Remove
            </Button>
          </span>
        );
      },
    },
  ];

  const filtering = search.trim() !== "" || status !== "all" || type !== "all";
  const from = filtered.length === 0 ? 0 : (current - 1) * PAGE_SIZE + 1;
  return (
    <div className="pf-stack">
      <div className="pf-filters" role="group" aria-label="Filter facts">
        <Field label="Search facts">
          <Input type="search" value={search} onChange={(e) => { setSearch(e.target.value); resetPage(); }} placeholder="Search the text of a fact" />
        </Field>
        <Field label="Status">
          <Select value={status} onChange={(e) => { setStatus(e.target.value as StatusFilter); resetPage(); }}>
            <option value="all">All ({all.length})</option>
            <option value="pending">Pending ({counts.pending})</option>
            <option value="confirmed">Confirmed ({counts.confirmed})</option>
          </Select>
        </Field>
        <Field label="Type">
          <Select value={type} onChange={(e) => { setType(e.target.value); resetPage(); }}>
            <option value="all">All types</option>
            {types.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      <div className="pf-actions" role="group" aria-label="Actions for selected facts">
        <Button size="sm" variant="primary" disabled={chosen.length === 0 || busy} onClick={() => void run(chosen.map((f) => f.id), (x) => api.profile.confirm(x), `${chosen.length} facts confirmed`)}>
          Confirm selected ({chosen.length})
        </Button>
        <Button size="sm" disabled={chosen.length < 2 || merging} onClick={() => setMergeText(chosen[0]?.text ?? "")} {...anchorProps("btn", "merge-facts")}>
          Merge selected ({chosen.length})
        </Button>
        <Button size="sm" variant="danger" disabled={chosen.length === 0 || busy} onClick={() => setRemoving(chosen.map((f) => f.id))}>
          Remove selected ({chosen.length})
        </Button>
      </div>
      {mergeText !== null ? (
        <div className="pf-merge">
          <Field label="Merged fact" hint={`${mergeText.length} / ${MAX_MERGE_CHARS} characters. Merge only facts of the same type and tier.`}>
            <Textarea rows={2} maxLength={MAX_MERGE_CHARS} value={mergeText} onChange={(e) => setMergeText(e.target.value)} />
          </Field>
          <div className="row">
            <Button variant="primary" loading={merging} disabled={mergeText.trim().length < 2} onClick={() => void runMerge()} {...anchorProps("btn", "merge-submit")}>
              Save merged fact
            </Button>
            <Button variant="ghost" onClick={() => setMergeText(null)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
      {problem ? <ProblemView error={problem} /> : null}
      {all.length === 0 ? (
        <EmptyState title="No facts yet" description="Import text in the Import tab. Extracted facts appear here for you to confirm, merge or remove." />
      ) : (
        <>
          <Table
            columns={columns}
            rows={visible}
            rowKey={(f) => f.id}
            label="Facts"
            isSelected={(f) => selected.has(f.id)}
            empty={filtering ? "No facts match these filters." : "No facts."}
          />
          <Pager page={current} pages={pages} total={filtered.length} from={from} to={Math.min(filtered.length, current * PAGE_SIZE)} onPage={setPage} label="Facts pages" />
        </>
      )}
      <ConfirmDialog
        open={removing !== null}
        title={removing && removing.length > 1 ? `Remove ${removing.length} facts?` : "Remove this fact?"}
        description="The fact is deleted from your profile and the knowledge graph, and founder fit is recalculated. This cannot be undone."
        confirmLabel={removing && removing.length > 1 ? `Remove ${removing.length} facts` : "Remove fact"}
        tone="danger"
        busy={busy}
        onConfirm={() => void confirmRemove()}
        onCancel={() => setRemoving(null)}
      />
    </div>
  );
}
