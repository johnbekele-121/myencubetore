import { useState } from "react";
import type { PrototypeSpec } from "@mye/contracts";
import { Badge, Button, EmptyState, ErrorState, Spinner } from "@mye/ui";
import { api } from "../../api/client";
import { anchorProps } from "../../anchors";
import { useIdeaId } from "../../app/useIdeaId";
import { onStageChanged } from "../../state/invalidate";
import { setQueryData, useQuery } from "../../state/useQuery";
import { ArtifactBasis, Field, GENERATING, Page, ProblemView, StageBar, ChangedBanner, toLines, useAction, useEditGuard, useStageReached } from "./common";

type Feature = PrototypeSpec["features"][number];
type Screen = PrototypeSpec["screens"][number];
const MAX_FEATURES = 50;
const MAX_SCREENS = 30;
const MAX_ELEMENTS = 30;
const PRIORITY_TONE = { must: "crit", should: "warn", could: "neutral" } as const;

function View({ spec }: { spec: PrototypeSpec }) {
  return (
    <>
      <div className="st-card">
        <h2>Summary</h2>
        <p>{spec.summary}</p>
      </div>
      <section className="st-card" aria-label="Features">
        <h2>Features</h2>
        <ul className="st-list">
          {spec.features.map((f) => (
            <li key={f.id} className="st-item">
              <p className="st-title">
                {f.title} <Badge tone={PRIORITY_TONE[f.priority]}>{f.priority}</Badge>
              </p>
              <p>{f.description}</p>
            </li>
          ))}
        </ul>
      </section>
      <section className="st-card" aria-label="Screens">
        <h2>Screens</h2>
        <ul className="st-list">
          {spec.screens.map((s) => (
            <li key={s.id} className="st-item">
              <p className="st-title">{s.name}</p>
              <p>{s.purpose}</p>
              {s.elements.length ? (
                <ul>
                  {s.elements.map((el, i) => (
                    <li key={i}>{el}</li>
                  ))}
                </ul>
              ) : null}
            </li>
          ))}
        </ul>
      </section>
    </>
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
  const submit = () => onSave({ ...spec, summary, features, screens: screens.map((s, i) => ({ ...s, elements: toLines(elementsText[i] ?? "", MAX_ELEMENTS) })) });
  return (
    <form
      className="st-card"
      aria-label="Edit prototype"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <Field label="Summary">
        <textarea value={summary} maxLength={2000} onChange={(e) => setSummary(e.target.value)} />
      </Field>
      <h2>Features</h2>
      {features.map((f, i) => (
        <div key={f.id} className="st-row" role="group" aria-label={`Feature ${i + 1}`}>
          <Field label="Title">
            <input value={f.title} maxLength={200} onChange={(e) => patchF(i, { title: e.target.value })} />
          </Field>
          <Field label="Description">
            <textarea value={f.description} maxLength={1000} onChange={(e) => patchF(i, { description: e.target.value })} />
          </Field>
          <Field label="Priority">
            <select value={f.priority} onChange={(e) => patchF(i, { priority: e.target.value as Feature["priority"] })}>
              <option value="must">must</option>
              <option value="should">should</option>
              <option value="could">could</option>
            </select>
          </Field>
          <Button size="sm" onClick={() => setFeatures((l) => l.filter((_, j) => j !== i))}>
            Remove feature {i + 1}
          </Button>
        </div>
      ))}
      <div>
        <Button size="sm" disabled={features.length >= MAX_FEATURES} onClick={() => setFeatures((l) => [...l, { id: newId("feat", l.map((x) => x.id)), title: "", description: "", priority: "should" }])}>
          Add feature
        </Button>
      </div>
      <h2>Screens</h2>
      {screens.map((s, i) => (
        <div key={s.id} className="st-row" role="group" aria-label={`Screen ${i + 1}`}>
          <Field label="Name">
            <input value={s.name} maxLength={120} onChange={(e) => patchS(i, { name: e.target.value })} />
          </Field>
          <Field label="Purpose">
            <textarea value={s.purpose} maxLength={600} onChange={(e) => patchS(i, { purpose: e.target.value })} />
          </Field>
          <Field label="Elements (one per line)">
            <textarea value={elementsText[i] ?? ""} onChange={(e) => setElementsText((l) => l.map((x, j) => (j === i ? e.target.value : x)))} />
          </Field>
          <Button
            size="sm"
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
      <ProblemView problem={problem} />
      <div className="st-actions">
        <Button type="submit" variant="primary" loading={pending} {...anchorProps("btn", "save-prototype")}>
          {overwrite ? "Overwrite and save prototype" : "Save prototype"}
        </Button>
        <Button disabled={pending} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function Body({ ideaId }: { ideaId: string }) {
  const q = useQuery(`stages:${ideaId}:prototype`, (signal) => api.stages.prototype(ideaId, { signal }));
  const [editing, setEditing] = useState(false);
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
  if (q.loading) return <Spinner label="Loading prototype" />;
  if (q.error && q.data === undefined) return <ErrorState title="Could not load the prototype" message={q.error.message} onRetry={q.refetch} />;
  const spec = q.data;
  return (
    <>
      {!reached ? (
        <p className="st-note">Generating opens once the idea reaches the Prototype stage.</p>
      ) : null}
      {gen.pending ? (
        <p className="st-note" role="status">
          {GENERATING}
        </p>
      ) : null}
      {!spec ? (
        <EmptyState
          title="No prototype yet"
          description="Generate a feature list and screens from the latest report."
          action={
            <Button variant="primary" loading={gen.pending} disabled={!reached} onClick={() => void gen.run()} {...anchorProps("btn", "generate-prototype")}>
              Generate prototype spec
            </Button>
          }
        />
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
          <div className="st-actions">
            <Button
              onClick={() => {
                guardEdit.open();
                setEditing(true);
              }}
              {...anchorProps("btn", "edit-prototype")}
            >
              Edit
            </Button>
            <Button loading={gen.pending} disabled={!reached} onClick={() => void gen.run()} {...anchorProps("btn", "generate-prototype")}>
              Regenerate
            </Button>
          </div>
          <View spec={spec} />
        </>
      )}
      <ProblemView problem={gen.problem} />
    </>
  );
}

export default function PrototypePage() {
  const ideaId = useIdeaId();
  return (
    <Page title="Prototype">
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
