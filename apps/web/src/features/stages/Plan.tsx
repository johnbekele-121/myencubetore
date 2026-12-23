import { useState } from "react";
import type { BuildPlan } from "@mye/contracts";
import { Button, ConfirmDialog, DataList, EmptyState, ErrorState, Field, Input, PageHeader, Select, Table, Textarea, type TableColumn } from "@mye/ui";
import { api } from "../../api/client";
import { anchorProps } from "../../anchors";
import { useIdeaId } from "../../app/useIdeaId";
import { useLeaveGuard } from "../../state/useLeaveGuard";
import { onStageChanged } from "../../state/invalidate";
import { setQueryData, useQuery } from "../../state/useQuery";
import { ArtifactBasis, ChangedBanner, GENERATING, IntInput, LockedNotice, ProblemView, SaveBar, StageHeader, StageSkeleton, toLines, useAction, useEditGuard, useStageReached, type Problem } from "./common";

type Phase = BuildPlan["phases"][number];
type StackRow = BuildPlan["stack"][number];
type Staff = BuildPlan["staffing"][number];
const SOURCES: Staff["source"][] = ["founder", "hire", "contract", "agent"];
const LIMITS = { phases: 12, stack: 20, staffing: 20, deliverables: 20 };

/** Engine output as returned: primitives verbatim, nested values as JSON text. No arithmetic. */
const verbatim = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v));

/** Display labels for the finance engine's keys (engines/finance-engine FinancePlan, amounts in PLN). Unknown keys fall back to sentence case. */
const FINANCE_LABELS: Record<string, string> = {
  expensesPln: "Expenses (PLN)",
  expensesConfirmed: "Expenses confirmed",
  surplusPln: "Surplus (PLN)",
  reserveTargetPln: "Reserve target (PLN)",
  toReservePln: "To reserve (PLN)",
  toVenturePln: "To venture (PLN)",
  totalPln: "Total (PLN)",
  leanPln: "Lean budget (PLN)",
  paths: "Paths",
  runwayMonths: "Runway (months)",
  monthlyBurn: "Monthly burn",
};
export function financeLabel(key: string): string {
  const known = FINANCE_LABELS[key];
  if (known) return known;
  const words = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[._-]+/g, " ").trim().toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : key;
}

function Finance({ finance }: { finance: Record<string, unknown> }) {
  const entries = Object.entries(finance);
  if (!entries.length) return null;
  return (
    <section aria-label="Finance engine output">
      <h2>Finance engine output</h2>
      <DataList items={entries.map(([k, v]) => ({ id: k, label: financeLabel(k), value: verbatim(v) }))} />
    </section>
  );
}

const PHASE_COLUMNS: TableColumn<Phase>[] = [
  { id: "name", header: "Phase", cell: (p) => p.name, rowHeader: true, width: "12rem" },
  { id: "weeks", header: "Weeks", cell: (p) => p.weeks, numeric: true, width: "5rem" },
  { id: "goal", header: "Goal", cell: (p) => p.goal },
  {
    id: "deliverables",
    header: "Deliverables",
    cell: (p) =>
      p.deliverables.length ? (
        <ul className="st-bullets">
          {p.deliverables.map((d, i) => (
            <li key={i}>{d}</li>
          ))}
        </ul>
      ) : null,
  },
];
const STACK_COLUMNS: TableColumn<StackRow>[] = [
  { id: "layer", header: "Layer", cell: (s) => s.layer, rowHeader: true, width: "10rem" },
  { id: "choice", header: "Choice", cell: (s) => s.choice, width: "14rem" },
  { id: "why", header: "Why", cell: (s) => s.why },
];
const STAFF_COLUMNS: TableColumn<Staff>[] = [
  { id: "role", header: "Role", cell: (s) => s.role, rowHeader: true },
  { id: "count", header: "Count", cell: (s) => s.count, numeric: true, width: "5rem" },
  { id: "source", header: "Source", cell: (s) => s.source, width: "8rem" },
];

function View({ plan }: { plan: BuildPlan }) {
  return (
    <article className="st-doc">
      <section>
        <h2>Phases</h2>
        <Table label="Phases" columns={PHASE_COLUMNS} rows={plan.phases} rowKey={(p) => p.id} empty="No phases in this plan." />
      </section>
      <section>
        <h2>Stack</h2>
        <Table label="Stack" columns={STACK_COLUMNS} rows={plan.stack} rowKey={(s) => `${s.layer}:${s.choice}`} empty="No stack choices in this plan." />
      </section>
      <section>
        <h2>Staffing</h2>
        <Table label="Staffing" columns={STAFF_COLUMNS} rows={plan.staffing} rowKey={(s) => `${s.role}:${s.source}`} empty="No staffing in this plan." />
      </section>
      {plan.finance ? <Finance finance={plan.finance as Record<string, unknown>} /> : null}
    </article>
  );
}

let counter = 0;
const newId = (taken: string[]): string => {
  let id: string;
  do id = `phase-${++counter}`;
  while (taken.includes(id));
  return id;
};

function Editor({ plan, onSave, onCancel, pending, problem, overwrite }: { plan: BuildPlan; onSave: (p: BuildPlan) => void; onCancel: () => void; pending: boolean; overwrite: boolean; problem: Problem | null }) {
  const [phases, setPhases] = useState<Phase[]>(plan.phases);
  const [deliv, setDeliv] = useState<string[]>(plan.phases.map((p) => p.deliverables.join("\n")));
  const [stack, setStack] = useState<StackRow[]>(plan.stack);
  const [staffing, setStaffing] = useState<Staff[]>(plan.staffing);
  const upd = <T,>(set: (f: (l: T[]) => T[]) => void, i: number, p: Partial<T>) => set((l) => l.map((x, j) => (j === i ? { ...x, ...p } : x)));
  const draft = (): BuildPlan => {
    const { finance: _f, ...rest } = plan;
    return { ...rest, phases: phases.map((p, i) => ({ ...p, deliverables: toLines(deliv[i] ?? "", LIMITS.deliverables) })), stack, staffing };
  };
  const dirty = JSON.stringify(draft()) !== JSON.stringify((({ finance: _f, ...rest }) => rest)(plan));
  const guard = useLeaveGuard(dirty);
  const submit = () => {
    // finance is engine output and is not sent: the API keeps it only while phases and staffing are unchanged
    const { finance: _f, ...rest } = plan;
    onSave({ ...rest, phases: phases.map((p, i) => ({ ...p, deliverables: toLines(deliv[i] ?? "", LIMITS.deliverables) })), stack, staffing });
  };
  return (
    <>
    <form
      className="st-form"
      aria-label="Edit build plan"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <p className="st-muted">The finance output is kept only while phases and staffing stay unchanged.</p>
      <section>
        <h2>Phases</h2>
        {phases.map((p, i) => (
          <div key={p.id} className="st-row" role="group" aria-label={`Phase ${i + 1}`}>
            <Field label="Name">
              <Input value={p.name} maxLength={120} onChange={(e) => upd(setPhases, i, { name: e.target.value })} />
            </Field>
            <Field label="Goal">
              <Textarea rows={2} value={p.goal} maxLength={600} onChange={(e) => upd(setPhases, i, { goal: e.target.value })} />
            </Field>
            <Field label="Weeks">
              <IntInput min={1} max={52} value={p.weeks} onChange={(n) => upd(setPhases, i, { weeks: n })} />
            </Field>
            <Field label="Deliverables (one per line)">
              <Textarea rows={3} value={deliv[i] ?? ""} onChange={(e) => setDeliv((l) => l.map((x, j) => (j === i ? e.target.value : x)))} />
            </Field>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setPhases((l) => l.filter((_, j) => j !== i));
                setDeliv((l) => l.filter((_, j) => j !== i));
              }}
            >
              Remove phase {i + 1}
            </Button>
          </div>
        ))}
        <div>
          <Button
            size="sm"
            disabled={phases.length >= LIMITS.phases}
            onClick={() => {
              setPhases((l) => [...l, { id: newId(l.map((x) => x.id)), name: "", goal: "", weeks: 1, deliverables: [] }]);
              setDeliv((l) => [...l, ""]);
            }}
          >
            Add phase
          </Button>
        </div>
      </section>
      <section>
        <h2>Stack</h2>
        {stack.map((s, i) => (
          <div key={i} className="st-row" role="group" aria-label={`Stack row ${i + 1}`}>
            <Field label="Layer">
              <Input value={s.layer} maxLength={60} onChange={(e) => upd(setStack, i, { layer: e.target.value })} />
            </Field>
            <Field label="Choice">
              <Input value={s.choice} maxLength={120} onChange={(e) => upd(setStack, i, { choice: e.target.value })} />
            </Field>
            <Field label="Why">
              <Textarea rows={2} value={s.why} maxLength={400} onChange={(e) => upd(setStack, i, { why: e.target.value })} />
            </Field>
            <Button size="sm" variant="ghost" onClick={() => setStack((l) => l.filter((_, j) => j !== i))}>
              Remove stack row {i + 1}
            </Button>
          </div>
        ))}
        <div>
          <Button size="sm" disabled={stack.length >= LIMITS.stack} onClick={() => setStack((l) => [...l, { layer: "", choice: "", why: "" }])}>
            Add stack row
          </Button>
        </div>
      </section>
      <section>
        <h2>Staffing</h2>
        {staffing.map((s, i) => (
          <div key={i} className="st-row" role="group" aria-label={`Staffing row ${i + 1}`}>
            <Field label="Role">
              <Input value={s.role} maxLength={80} onChange={(e) => upd(setStaffing, i, { role: e.target.value })} />
            </Field>
            <Field label="Count">
              <IntInput min={0} max={50} value={s.count} onChange={(n) => upd(setStaffing, i, { count: n })} />
            </Field>
            <Field label="Source">
              <Select value={s.source} onChange={(e) => upd(setStaffing, i, { source: e.target.value as Staff["source"] })}>
                {SOURCES.map((o) => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
              </Select>
            </Field>
            <Button size="sm" variant="ghost" onClick={() => setStaffing((l) => l.filter((_, j) => j !== i))}>
              Remove staffing row {i + 1}
            </Button>
          </div>
        ))}
        <div>
          <Button size="sm" disabled={staffing.length >= LIMITS.staffing} onClick={() => setStaffing((l) => [...l, { role: "", count: 1, source: "founder" }])}>
            Add staffing row
          </Button>
        </div>
      </section>
      <SaveBar>
        <ProblemView problem={problem} />
        <div className="st-actions">
          <Button type="submit" variant="primary" loading={pending} {...anchorProps("btn", "save-plan")}>
            {overwrite ? "Overwrite and save plan" : "Save plan"}
          </Button>
          <Button disabled={pending} onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </SaveBar>
    </form>
    {guard}
    </>
  );
}

function Body({ ideaId }: { ideaId: string }) {
  const q = useQuery(`stages:${ideaId}:plan`, (signal) => api.stages.plan(ideaId, { signal }));
  const [editing, setEditing] = useState(false);
  const [confirmRegen, setConfirmRegen] = useState(false);
  const guardEdit = useEditGuard<BuildPlan>(
    q.data?.version,
    async () => (await api.stages.plan(ideaId)) ?? undefined,
    (latest) => setQueryData(`stages:${ideaId}:plan`, latest),
  );
  const done = () => {
    setEditing(false);
    onStageChanged(ideaId);
  };
  const reached = useStageReached(ideaId, "plan");
  const gen = useAction(() => api.stages.generatePlan(ideaId), done);
  const save = useAction((p: BuildPlan) => api.stages.savePlan(ideaId, p), done);
  const plan = q.data;
  const loaded = !q.loading && !(q.error && q.data === undefined);
  const actions = !loaded || !reached
    ? null
    : !plan
      ? (
          <Button variant="primary" loading={gen.pending} onClick={() => void gen.run()} {...anchorProps("btn", "generate-plan")}>
            Generate build plan
          </Button>
        )
      : editing
        ? null
        : (
            <>
              <Button
                onClick={() => {
                  guardEdit.open();
                  setEditing(true);
                }}
                {...anchorProps("btn", "edit-plan")}
              >
                Edit
              </Button>
              <Button loading={gen.pending} onClick={() => setConfirmRegen(true)} {...anchorProps("btn", "generate-plan")}>
                Regenerate
              </Button>
            </>
          );
  return (
    <>
      <StageHeader ideaId={ideaId} title="Build plan" description="Phases, stack and staffing from the prototype and report." actions={actions} moveIsPrimary={Boolean(plan) && !editing} />
      {gen.pending ? (
        <p className="st-note" role="status">
          {GENERATING}
        </p>
      ) : null}
      <ProblemView problem={gen.problem} />
      {q.loading ? (
        <StageSkeleton />
      ) : q.error && q.data === undefined ? (
        <ErrorState title="Could not load the build plan" message={q.error.message} onRetry={q.refetch} />
      ) : !reached && !plan ? (
        <LockedNotice ideaId={ideaId} stage="plan" />
      ) : !plan ? (
        <EmptyState title="No build plan yet" description="Use Generate build plan to draft phases, stack and staffing from the prototype and report." />
      ) : editing ? (
        <>
          {guardEdit.stale ? <ChangedBanner kind="build plan" base={guardEdit.base} current={plan.version} onReload={() => setEditing(false)} /> : null}
          <Editor
            plan={plan}
            pending={save.pending || guardEdit.checking}
            overwrite={guardEdit.stale}
            problem={save.problem}
            onSave={(p) => void guardEdit.guard(() => save.run(p))}
            onCancel={() => setEditing(false)}
          />
        </>
      ) : (
        <>
          <ArtifactBasis ideaId={ideaId} kind="plan" version={plan.version} />
          <View plan={plan} />
        </>
      )}
      <ConfirmDialog
        open={confirmRegen}
        title="Regenerate the build plan?"
        description="The current plan, including any edits you made, is replaced by a new version generated from the prototype and report. Earlier versions are not restored."
        confirmLabel="Regenerate"
        tone="danger"
        onCancel={() => setConfirmRegen(false)}
        onConfirm={() => {
          setConfirmRegen(false);
          void gen.run();
        }}
      />
    </>
  );
}

export default function PlanPage() {
  const ideaId = useIdeaId();
  return (
    <div className="st">
      {ideaId ? (
        <Body key={ideaId} ideaId={ideaId} />
      ) : (
        <>
          <PageHeader title="Build plan" />
          <EmptyState title="No idea selected" description="Pick an idea from the workspace." />
        </>
      )}
    </div>
  );
}
