import { useState } from "react";
import type { PrototypeSpec } from "@mye/contracts";
import { Button, ConfirmDialog, EmptyState, ErrorState, Field, Input, PageHeader, Select, Table, Textarea, type TableColumn } from "@mye/ui";
import { api } from "../../api/client";
import { anchorProps } from "../../anchors";
import { useIdeaId } from "../../app/useIdeaId";
import { useLeaveGuard } from "../../state/useLeaveGuard";
import { onStageChanged } from "../../state/invalidate";
import { setQueryData, useQuery } from "../../state/useQuery";
import { ArtifactBasis, ChangedBanner, GENERATING, LockedNotice, ProblemView, SaveBar, StageHeader, StageSkeleton, toLines, useAction, useEditGuard, useStageReached } from "./common";

type Feature = PrototypeSpec["features"][number];
type Screen = PrototypeSpec["screens"][number];
const MAX_FEATURES = 50;
const MAX_SCREENS = 30;
const MAX_ELEMENTS = 30;

const FEATURE_COLUMNS: TableColumn<Feature>[] = [
  { id: "title", header: "Feature", cell: (f) => f.title, rowHeader: true, width: "14rem" },
  { id: "priority", header: "Priority", cell: (f) => f.priority, width: "6rem" },
  { id: "description", header: "Description", cell: (f) => f.description },
];

function View({ spec }: { spec: PrototypeSpec }) {
  return (
    <article className="st-doc">
      <section>
        <h2>Summary</h2>
        <p className="st-prose">{spec.summary}</p>
      </section>
      <section>
        <h2>Features</h2>
        <Table label="Features" columns={FEATURE_COLUMNS} rows={spec.features} rowKey={(f) => f.id} empty="No features in this prototype." />
      </section>
      <section>
        <h2>Screens</h2>
        {spec.screens.length === 0 ? <p className="st-muted">No screens in this prototype.</p> : null}
        {spec.screens.map((s) => (
          <div key={s.id} className="st-screen">
            <h3>{s.name}</h3>
            <p className="st-prose">{s.purpose}</p>
            {s.elements.length ? (
              <ul className="st-bullets">
                {s.elements.map((el, i) => (
                  <li key={i}>{el}</li>
                ))}
              </ul>
            ) : null}
          </div>
        ))}
      </section>
    </article>
  );
}

let counter = 0;
const newId = (p: string, taken: string[]): string => {
  let id: string;
  do id = `${p}-${++counter}`;
  while (taken.includes(id));
  return id;
};

function Editor({ spec, onSave, onCancel, pending, problem, overwrite }: { spec: PrototypeSpec; onSave: (s: PrototypeSpec) => void; onCancel: () => void; pending: boolean; overwrite: boolean; problem: Parameters<typeof ProblemView>[0]["problem"] }) {
  const [summary, setSummary] = useState(spec.summary);
  const [features, setFeatures] = useState<Feature[]>(spec.features);
  const [screens, setScreens] = useState<Screen[]>(spec.screens);
  const [elementsText, setElementsText] = useState<string[]>(spec.screens.map((s) => s.elements.join("\n")));
  const patchF = (i: number, p: Partial<Feature>) => setFeatures((l) => l.map((x, j) => (j === i ? { ...x, ...p } : x)));
  const patchS = (i: number, p: Partial<Screen>) => setScreens((l) => l.map((x, j) => (j === i ? { ...x, ...p } : x)));
  const draft = (): PrototypeSpec => ({ ...spec, summary, features, screens: screens.map((s, i) => ({ ...s, elements: toLines(elementsText[i] ?? "", MAX_ELEMENTS) })) });
  const submit = () => onSave(draft());
  const dirty = JSON.stringify(draft()) !== JSON.stringify(spec);
  const guard = useLeaveGuard(dirty);
  return (
    <>
    <form
      className="st-form"
      aria-label="Edit prototype"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <section>
        <Field label="Summary">
          <Textarea rows={3} value={summary} maxLength={2000} onChange={(e) => setSummary(e.target.value)} />
        </Field>
      </section>
      <section>
        <h2>Features</h2>
        {features.map((f, i) => (
          <div key={f.id} className="st-row" role="group" aria-label={`Feature ${i + 1}`}>
            <Field label="Title">
              <Input value={f.title} maxLength={200} onChange={(e) => patchF(i, { title: e.target.value })} />
            </Field>
            <Field label="Description">
              <Textarea rows={2} value={f.description} maxLength={1000} onChange={(e) => patchF(i, { description: e.target.value })} />
            </Field>
            <Field label="Priority">
              <Select value={f.priority} onChange={(e) => patchF(i, { priority: e.target.value as Feature["priority"] })}>
                <option value="must">must</option>
                <option value="should">should</option>
                <option value="could">could</option>
              </Select>
            </Field>
            <Button size="sm" variant="ghost" onClick={() => setFeatures((l) => l.filter((_, j) => j !== i))}>
              Remove feature {i + 1}
            </Button>
          </div>
        ))}
        <div>
          <Button size="sm" disabled={features.length >= MAX_FEATURES} onClick={() => setFeatures((l) => [...l, { id: newId("feat", l.map((x) => x.id)), title: "", description: "", priority: "should" }])}>
            Add feature
          </Button>
        </div>
      </section>
      <section>
        <h2>Screens</h2>
        {screens.map((s, i) => (
          <div key={s.id} className="st-row" role="group" aria-label={`Screen ${i + 1}`}>
            <Field label="Name">
              <Input value={s.name} maxLength={120} onChange={(e) => patchS(i, { name: e.target.value })} />
            </Field>
            <Field label="Purpose">
              <Textarea rows={2} value={s.purpose} maxLength={600} onChange={(e) => patchS(i, { purpose: e.target.value })} />
            </Field>
            <Field label="Elements (one per line)">
              <Textarea rows={3} value={elementsText[i] ?? ""} onChange={(e) => setElementsText((l) => l.map((x, j) => (j === i ? e.target.value : x)))} />
            </Field>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setScreens((l) => l.filter((_, j) => j !== i));
                setElementsText((l) => l.filter((_, j) => j !== i));
              }}
            >
              Remove screen {i + 1}
            </Button>
          </div>
        ))}
        <div>
          <Button
            size="sm"
            disabled={screens.length >= MAX_SCREENS}
            onClick={() => {
              setScreens((l) => [...l, { id: newId("screen", l.map((x) => x.id)), name: "", purpose: "", elements: [] }]);
              setElementsText((l) => [...l, ""]);
            }}
          >
            Add screen
          </Button>
        </div>
      </section>
      <SaveBar>
        <ProblemView problem={problem} />
        <div className="st-actions">
          <Button type="submit" variant="primary" loading={pending} {...anchorProps("btn", "save-prototype")}>
            {overwrite ? "Overwrite and save prototype" : "Save prototype"}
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
  const q = useQuery(`stages:${ideaId}:prototype`, (signal) => api.stages.prototype(ideaId, { signal }));
  const [editing, setEditing] = useState(false);
  const [confirmRegen, setConfirmRegen] = useState(false);
  const guardEdit = useEditGuard<PrototypeSpec>(
    q.data?.version,
    async () => (await api.stages.prototype(ideaId)) ?? undefined,
    (latest) => setQueryData(`stages:${ideaId}:prototype`, latest),
  );
  const reached = useStageReached(ideaId, "prototype");
  const gen = useAction(() => api.stages.generatePrototype(ideaId), () => {
    setEditing(false);
    onStageChanged(ideaId);
  });
  const save = useAction((s: PrototypeSpec) => api.stages.savePrototype(ideaId, s), () => {
    setEditing(false);
    onStageChanged(ideaId);
  });
  const spec = q.data;
  const loaded = !q.loading && !(q.error && q.data === undefined);
  const actions = !loaded || !reached
    ? null
    : !spec
      ? (
          <Button variant="primary" loading={gen.pending} onClick={() => void gen.run()} {...anchorProps("btn", "generate-prototype")}>
            Generate prototype spec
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
                {...anchorProps("btn", "edit-prototype")}
              >
                Edit
              </Button>
              <Button loading={gen.pending} onClick={() => setConfirmRegen(true)} {...anchorProps("btn", "generate-prototype")}>
                Regenerate
              </Button>
            </>
          );
  return (
    <>
      <StageHeader ideaId={ideaId} title="Prototype" description="Features and screens drafted from the latest report." actions={actions} moveIsPrimary={Boolean(spec) && !editing} />
      {gen.pending ? (
        <p className="st-note" role="status">
          {GENERATING}
        </p>
      ) : null}
      <ProblemView problem={gen.problem} />
      {q.loading ? (
        <StageSkeleton />
      ) : q.error && q.data === undefined ? (
        <ErrorState title="Could not load the prototype" message={q.error.message} onRetry={q.refetch} />
      ) : !reached && !spec ? (
        <LockedNotice ideaId={ideaId} stage="prototype" />
      ) : !spec ? (
        <EmptyState title="No prototype yet" description="Use Generate prototype spec to draft a feature list and screens from the latest report." />
      ) : editing ? (
        <>
          {guardEdit.stale ? <ChangedBanner kind="prototype" base={guardEdit.base} current={spec.version} onReload={() => setEditing(false)} /> : null}
          <Editor
            spec={spec}
            pending={save.pending || guardEdit.checking}
            overwrite={guardEdit.stale}
            problem={save.problem}
            onSave={(s) => void guardEdit.guard(() => save.run(s))}
            onCancel={() => setEditing(false)}
          />
        </>
      ) : (
        <>
          <ArtifactBasis ideaId={ideaId} kind="prototype" version={spec.version} />
          <View spec={spec} />
        </>
      )}
      <ConfirmDialog
        open={confirmRegen}
        title="Regenerate the prototype?"
        description="The current prototype, including any edits you made, is replaced by a new version generated from the latest report. Earlier versions are not restored."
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

export default function PrototypePage() {
  const ideaId = useIdeaId();
  return (
    <div className="st">
      {ideaId ? (
        <Body key={ideaId} ideaId={ideaId} />
      ) : (
        <>
          <PageHeader title="Prototype" />
          <EmptyState title="No idea selected" description="Pick an idea from the workspace." />
        </>
      )}
    </div>
  );
}
