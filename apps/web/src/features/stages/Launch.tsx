import { useState } from "react";
import { Banner, Button, EmptyState, ErrorState, Icon, PageHeader, Table, type TableColumn } from "@mye/ui";
import type { LaunchBundle } from "@mye/contracts";
import { api } from "../../api/client";
import { anchorProps } from "../../anchors";
import { useIdeaId } from "../../app/useIdeaId";
import { useQuery } from "../../state/useQuery";
import { LockedNotice, ProblemView, StageHeader, StageSkeleton, problemOf, stageAtLeast, useAction } from "./common";

const EXT = { zip: "zip", markdown: "md" } as const;
export const REVOKE_AFTER_MS = 10_000;
const BYTES = new Intl.NumberFormat("en-US");

/** Save through a Blob and an object URL. The URL is revoked after a delay: revoking right after the click can cancel the download in some browsers. */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const revoke = () => URL.revokeObjectURL(url);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
  } catch (e) {
    revoke();
    throw e;
  }
  setTimeout(revoke, REVOKE_AFTER_MS);
}

type FileRow = LaunchBundle["files"][number];
const FILE_COLUMNS: TableColumn<FileRow>[] = [
  { id: "path", header: "File", cell: (f) => <span className="st-title">{f.path}</span>, rowHeader: true },
  { id: "bytes", header: "Size (bytes)", cell: (f) => BYTES.format(f.bytes), numeric: true, width: "9rem" },
];

function Manifest({ ideaId }: { ideaId: string }) {
  const q = useQuery(`stages:${ideaId}:launch`, (signal) => api.stages.launch(ideaId, "zip", { signal }));
  if (q.loading) return <StageSkeleton />;
  if (q.error && !q.data) {
    const p = problemOf(q.error);
    return (
      <Banner
        tone="warn"
        role="status"
        title="Bundle not ready"
        action={
          <Button size="sm" onClick={q.refetch}>
            Retry
          </Button>
        }
      >
        <ProblemView problem={p} />
      </Banner>
    );
  }
  if (!q.data) return <ErrorState title="Could not load the bundle" message="" onRetry={q.refetch} />;
  const b: LaunchBundle = q.data;
  return (
    <article className="st-doc">
      <section>
        <h2>Bundle files</h2>
        <Table label="Bundle files" columns={FILE_COLUMNS} rows={b.files} rowKey={(f) => f.path} empty="The bundle has no files yet." />
      </section>
    </article>
  );
}

export default function LaunchPage() {
  const ideaId = useIdeaId();
  const dl = (format: LaunchBundle["format"]) => async () => {
    if (!ideaId) return;
    const { blob, filename } = await api.stages.download(ideaId, format);
    saveBlob(blob, filename ?? `${ideaId}.${EXT[format]}`);
  };
  // Do not ask for the bundle before the idea reaches Launch: the export answers 409 until then.
  const state = useQuery(ideaId ? `stages:${ideaId}:state` : null, (signal) => api.stages.state(ideaId as string, { signal }));
  const locked = state.data !== undefined && !stageAtLeast(state.data.stage, "launch");
  const waiting = state.data === undefined && state.loading;
  const zip = useAction(dl("zip"));
  const md = useAction(dl("markdown"));
  // Show the problem of whichever download ran last, so a later success clears an earlier failure.
  const [last, setLast] = useState<LaunchBundle["format"] | null>(null);
  if (!ideaId)
    return (
      <div className="st">
        <PageHeader title="Launch" />
        <EmptyState title="No idea selected" description="Pick an idea from the workspace." />
      </div>
    );
  return (
    <div className="st">
      <StageHeader
        ideaId={ideaId}
        title="Launch"
        description="Export the plan, prototype and report as a bundle."
        actions={
          <>
            <Button variant="primary" loading={zip.pending} disabled={md.pending || locked} onClick={() => { setLast("zip"); void zip.run(); }} {...anchorProps("btn", "export-zip")}>
              <Icon name="download" /> Download zip
            </Button>
            <Button loading={md.pending} disabled={zip.pending || locked} onClick={() => { setLast("markdown"); void md.run(); }} {...anchorProps("btn", "export-markdown")}>
              <Icon name="download" /> Download markdown
            </Button>
          </>
        }
      />
      <ProblemView problem={last === "zip" ? zip.problem : last === "markdown" ? md.problem : null} />
      {waiting ? <StageSkeleton /> : locked ? <LockedNotice ideaId={ideaId} stage="launch" verb="Exporting" /> : <Manifest key={ideaId} ideaId={ideaId} />}
    </div>
  );
}
