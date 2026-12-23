import { useState } from "react";
import type { BuildPlan } from "@mye/contracts";
import { Badge, Button, EmptyState, ErrorState, Spinner } from "@mye/ui";
import { api } from "../../api/client";
import { anchorProps } from "../../anchors";
import { useIdeaId } from "../../app/useIdeaId";
import { onStageChanged } from "../../state/invalidate";
import { setQueryData, useQuery } from "../../state/useQuery";
import { ArtifactBasis, Field, IntInput, GENERATING, Page, ProblemView, StageBar, ChangedBanner, toLines, useAction, useEditGuard, useStageReached, type Problem } from "./common";

type Phase = BuildPlan["phases"][number];
type StackRow = BuildPlan["stack"][number];
type Staff = BuildPlan["staffing"][number];
const SOURCES: Staff["source"][] = ["founder", "hire", "contract", "agent"];
const LIMITS = { phases: 12, stack: 20, staffing: 20, deliverables: 20 };

/** Engine output as returned: primitives verbatim, nested values as JSON text. No arithmetic. */
const verbatim = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v));

function Finance({ finance }: { finance: Record<string, unknown> }) {
  const entries = Object.entries(finance);
  if (!entries.length) return null;
  return (
    <section className="st-card" aria-label="Finance engine output">
      <h2>Finance engine output</h2>
      <dl className="st-kv">
        {entries.map(([k, v]) => (
          <div key={k} style={{ display: "contents" }}>
            <dt>{k}</dt>
            <dd>{verbatim(v)}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function View({ plan }: { plan: BuildPlan }) {
  return (
    <>
      <section className="st-card" aria-label="Phases">
        <h2>Phases</h2>
        <ul className="st-list">
          {plan.phases.map((p) => (
            <li key={p.id} className="st-item">
              <p className="st-title">
                {p.name} <Badge>{p.weeks} {p.weeks === 1 ? "week" : "weeks"}</Badge>
              </p>
              <p>{p.goal}</p>
              {p.deliverables.length ? (
                <ul>
                  {p.deliverables.map((d, i) => (
                    <li key={i}>{d}</li>
                  ))}
                </ul>
              ) : null}
            </li>
          ))}
        </ul>
      </section>
      <section className="st-card" aria-label="Stack">
        <h2>Stack</h2>
        <ul className="st-list">
          {plan.stack.map((s, i) => (
            <li key={i} className="st-item">
              <p className="st-title">
                {s.layer}: {s.choice}
              </p>
              <p>{s.why}</p>
            </li>
          ))}
        </ul>
      </section>
      <section className="st-card" aria-label="Staffing">
        <h2>Staffing</h2>
        <ul className="st-list">
          {plan.staffing.map((s, i) => (
            <li key={i} className="st-item">
              <p className="st-title">
                {s.role} <Badge>{s.count}</Badge> <Badge tone="accent">{s.source}</Badge>
              </p>
            </li>
          ))}
        </ul>
      </section>
      {plan.finance ? <Finance finance={plan.finance as Record<string, unknown>} /> : null}
    </>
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
  const submit = () => {
    // finance is engine output and is not sent: the API keeps it only while phases and staffing are unchanged
    const { finance: _f, ...rest } = plan;
    onSave({ ...rest, phases: phases.map((p, i) => ({ ...p, deliverables: toLines(deliv[i] ?? "", LIMITS.deliverables) })), stack, staffing });
  };
  return (
    <form
      className="st-card"
      aria-label="Edit build plan"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <p className="st-muted">The finance output is kept only while phases and staffing stay unchanged.</p>
      <h2>Phases</h2>
      {phases.map((p, i) => (
        <div key={p.id} className="st-row" role="group" aria-label={`Phase ${i + 1}`}>
          <Field label="Name">
            <input value={p.name} maxLength={120} onChange={(e) => upd(setPhases, i, { name: e.target.value })} />
          </Field>
          <Field label="Goal">
            <textarea value={p.goal} maxLength={600} onChange={(e) => upd(setPhases, i, { goal: e.target.value })} />
          </Field>
          <Field label="Weeks">
            <IntInput min={1} max={52} value={p.weeks} onChange={(n) => upd(setPhases, i, { weeks: n })} />
          </Field>
          <Field label="Deliverables (one per line)">
            <textarea value={deliv[i] ?? ""} onChange={(e) => setDeliv((l) => l.map((x, j) => (j === i ? e.target.value : x)))} />
          </Field>
          <Button
            size="sm"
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
      <h2>Stack</h2>
      {stack.map((s, i) => (
        <div key={i} className="st-row" role="group" aria-label={`Stack row ${i + 1}`}>
          <Field label="Layer">
            <input value={s.layer} maxLength={60} onChange={(e) => upd(setStack, i, { layer: e.target.value })} />
          </Field>
          <Field label="Choice">
            <input value={s.choice} maxLength={120} onChange={(e) => upd(setStack, i, { choice: e.target.value })} />
          </Field>
          <Field label="Why">
            <textarea value={s.why} maxLength={400} onChange={(e) => upd(setStack, i, { why: e.target.value })} />
          </Field>
          <Button size="sm" onClick={() => setStack((l) => l.filter((_, j) => j !== i))}>
            Remove stack row {i + 1}
          </Button>
        </div>
      ))}
      <div>
        <Button size="sm" disabled={stack.length >= LIMITS.stack} onClick={() => setStack((l) => [...l, { layer: "", choice: "", why: "" }])}>
          Add stack row
        </Button>
      </div>
      <h2>Staffing</h2>
      {staffing.map((s, i) => (
        <div key={i} className="st-row" role="group" aria-label={`Staffing row ${i + 1}`}>
          <Field label="Role">
            <input value={s.role} maxLength={80} onChange={(e) => upd(setStaffing, i, { role: e.target.value })} />
          </Field>
          <Field label="Count">
            <IntInput min={0} max={50} value={s.count} onChange={(n) => upd(setStaffing, i, { count: n })} />
          </Field>
          <Field label="Source">
            <select value={s.source} onChange={(e) => upd(setStaffing, i, { source: e.target.value as Staff["source"] })}>
              {SOURCES.map((o) => (
                <option key={o} value={o}>
                  {o}
                </option>
              ))}
            </select>
          </Field>
          <Button size="sm" onClick={() => setStaffing((l) => l.filter((_, j) => j !== i))}>
            Remove staffing row {i + 1}
          </Button>
        </div>
      ))}
      <div>
        <Button size="sm" disabled={staffing.length >= LIMITS.staffing} onClick={() => setStaffing((l) => [...l, { role: "", count: 1, source: "founder" }])}>
          Add staffing row
        </Button>
      </div>
      <ProblemView problem={problem} />
      <div className="st-actions">
        <Button type="submit" variant="primary" loading={pending} {...anchorProps("btn", "save-plan")}>
          {overwrite ? "Overwrite and save plan" : "Save plan"}
        </Button>
        <Button disabled={pending} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function Body({ ideaId }: { ideaId: string }) {
  const q = useQuery(`stages:${ideaId}:plan`, (signal) => api.stages.plan(ideaId, { signal }));
  const [editing, setEditing] = useState(false);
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
  if (q.loading) return <Spinner label="Loading build plan" />;
  if (q.error && q.data === undefined) return <ErrorState title="Could not load the build plan" message={q.error.message} onRetry={q.refetch} />;
  const plan = q.data;
  return (
    <>
      {!reached ? (
        <p className="st-note">Generating opens once the idea reaches the Build plan stage.</p>
      ) : null}
      {gen.pending ? (
        <p className="st-note" role="status">
          {GENERATING}
        </p>
      ) : null}
      {!plan ? (
        <EmptyState
          title="No build plan yet"
          description="Generate phases, stack and staffing from the prototype and report."
          action={
            <Button variant="primary" loading={gen.pending} disabled={!reached} onClick={() => void gen.run()} {...anchorProps("btn", "generate-plan")}>
              Generate build plan
            </Button>
          }
        />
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
          <div className="st-actions">
            <Button
              onClick={() => {
                guardEdit.open();
                setEditing(true);
              }}
              {...anchorProps("btn", "edit-plan")}
            >
              Edit
            </Button>
            <Button loading={gen.pending} disabled={!reached} onClick={() => void gen.run()} {...anchorProps("btn", "generate-plan")}>
              Regenerate
            </Button>
          </div>
          <View plan={plan} />
        </>
      )}
      <ProblemView problem={gen.problem} />
    </>
  );
}

export default function PlanPage() {
  const ideaId = useIdeaId();
  return (
    <Page title="Build plan">
      {ideaId ? (
        <>
          <StageBar ideaId={ideaId} />
          <Body key={ideaId} ideaId={ideaId} />
        </>
      ) : (
        <EmptyState title="No idea selected" description="Pick an idea from the workspace." />
      )}
    </Page>
  );
}
