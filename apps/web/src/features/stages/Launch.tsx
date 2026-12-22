import { useState } from "react";
import { Button, EmptyState, ErrorState, Spinner } from "@mye/ui";
import type { LaunchBundle } from "@mye/contracts";
import { api } from "../../api/client";
import { anchorProps } from "../../anchors";
import { useIdeaId } from "../../app/useIdeaId";
import { useQuery } from "../../state/useQuery";
import { Page, ProblemView, StageBar, problemOf, useAction } from "./common";

const EXT = { zip: "zip", markdown: "md" } as const;
export const REVOKE_AFTER_MS = 10_000;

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

function Manifest({ ideaId }: { ideaId: string }) {
  const q = useQuery(`stages:${ideaId}:launch`, (signal) => api.stages.launch(ideaId, "zip", { signal }));
  if (q.loading) return <Spinner label="Loading bundle" />;
  if (q.error && !q.data) {
    const p = problemOf(q.error);
    return (
      <div className="st-card">
        <h2>Bundle not ready</h2>
        <ProblemView problem={p} />
        <div>
          <Button size="sm" onClick={q.refetch}>
            Retry
          </Button>
        </div>
      </div>
    );
  }
  if (!q.data) return <ErrorState title="Could not load the bundle" message="" onRetry={q.refetch} />;
  const b: LaunchBundle = q.data;
  return (
    <section className="st-card" aria-label="Bundle files">
      <h2>Bundle files</h2>
      <ul className="st-list">
        {b.files.map((f) => (
          <li key={f.path} className="st-item">
            <p className="st-title">{f.path}</p>
            <p className="st-muted">{f.bytes} bytes</p>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Downloads({ ideaId }: { ideaId: string }) {
  const dl = (format: LaunchBundle["format"]) => async () => {
    const { blob, filename } = await api.stages.download(ideaId, format);
    saveBlob(blob, filename ?? `${ideaId}.${EXT[format]}`);
  };
  const zip = useAction(dl("zip"));
  const md = useAction(dl("markdown"));
  // Show the problem of whichever download ran last, so a later success clears an earlier failure.
  const [last, setLast] = useState<LaunchBundle["format"] | null>(null);
  return (
    <>
      <div className="st-actions">
        <Button variant="primary" loading={zip.pending} disabled={md.pending} onClick={() => { setLast("zip"); void zip.run(); }} {...anchorProps("btn", "export-zip")}>
          Download zip
        </Button>
        <Button loading={md.pending} disabled={zip.pending} onClick={() => { setLast("markdown"); void md.run(); }} {...anchorProps("btn", "export-markdown")}>
          Download markdown
        </Button>
      </div>
      <ProblemView problem={last === "zip" ? zip.problem : last === "markdown" ? md.problem : null} />
    </>
  );
}

export default function LaunchPage() {
  const ideaId = useIdeaId();
  return (
    <Page title="Launch">
      {ideaId ? (
        <>
          <StageBar ideaId={ideaId} />
          <Manifest ideaId={ideaId} />
          <Downloads ideaId={ideaId} />
        </>
      ) : (
        <EmptyState title="No idea selected" description="Pick an idea from the workspace." />
      )}
    </Page>
  );
}
