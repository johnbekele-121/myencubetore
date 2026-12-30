// Client-side safety net for navigator steps: the server's `requiresConfirm` is not trusted on its own.
// Read-only allowlist; everything else (every other btn:*, qa-submit:*, any type/select) counts as a write.
import { parseAnchor, type AnchorArea, type UiAction } from "@mye/contracts";

type Kind = UiAction["kind"];

/** Areas whose elements only show or reveal things (click / focus / navigate). */
const VIEW_AREAS: ReadonlySet<AnchorArea> = new Set<AnchorArea>(["stage", "tab", "persona", "dim", "kpi", "finding", "flag", "source", "assumption", "graph-node", "coverage", "qa", "qa-input", "verdict", "alt", "feat", "intake", "profile"]);

/** Buttons that only open, close or preview. */
const READ_ONLY_BTN = [/^new-idea$/, /^show-change$/, /^edit-score-[A-Za-z0-9_.-]+$/, /^merge-facts$/, /^edit-(prototype|plan)$/, /^open-chat$/, /^close-chat$/, /^export-pdf$/, /^edit-idea$/, /^cancel-edit-idea$/, /^show-original$/, /^intake-cancel$/];

/** Read-only buttons that carry a sub segment (the row id), e.g. `btn:show-document:d_0a1b2c3d`. */
const READ_ONLY_BTN_WITH_SUB = [/^show-document$/, /^show-idea$/, /^intake-edit$/, /^open-brief$/, /^show-rubric$/];

/** Chat's own controls: the executor never acts on them (it must not allow itself, or send a message for you). */
const REFUSED = new Set(["btn:chat-allow", "btn:chat-skip", "btn:chat-stop-steps", "btn:chat-input", "btn:send-chat", "btn:cancel-chat"]);

export const isRefusedAnchor = (anchor: string): boolean => REFUSED.has(anchor);

/** True when acting on this anchor may change data or send something outward. Unknown or invalid anchors count as writes. */
export function anchorWrites(anchor: string, kind: Kind): boolean {
  const p = parseAnchor(anchor);
  if (!p) return true;
  if (kind === "type" || kind === "select") return true;
  if (p.area === "btn") {
    if (p.sub !== undefined) return !READ_ONLY_BTN_WITH_SUB.some((re) => re.test(p.id));
    return !READ_ONLY_BTN.some((re) => re.test(p.id));
  }
  return !VIEW_AREAS.has(p.area);
}

const BTN_LABELS: Record<string, string> = {
  "start-run": "Start the run",
  "approve-prototype": "Approve the gate and move to Prototype",
  "save-settings": "Save settings",
  "test-connection": "Test a provider connection",
  "cancel-run": "Cancel the running run",
  "show-change": "Show a diff",
  "generate-prototype": "Generate the prototype spec (model call)",
  "generate-plan": "Generate the build plan (model call)",
  "save-prototype": "Save the prototype spec",
  "save-plan": "Save the build plan",
  "move-stage": "Move the idea to the next stage",
  "export-pdf": "Download the report as a PDF",
  "export-zip": "Download the launch bundle (zip)",
  "export-markdown": "Download the launch bundle (markdown)",
  "import-profile": "Import pasted text into the builder profile",
  "retry-document": "Retry processing an imported document (model call)",
  "delete-document": "Delete an imported document",
  "show-document": "Show the kept text of an imported document",
  "show-rubric": "Show the scoring rubric of a dimension",
  "new-idea": "Open the new-idea form",
  "create-idea": "Create the idea and open its brief",
  "intake-next": "Send the answers and get the next questions (model call)",
  "intake-finish": "Skip the remaining brief questions (model call)",
  "intake-restart": "Clear the brief and start the questions over",
  "rerun-copy": "Create a copy of the idea for a new run",
  "save-idea": "Save the idea title and summary",
  "answer-question": "Save the answer to a profile question (may use a model to apply typed text)",
  "dismiss-question": "Skip a profile question",
  "retry-rescore": "Try the re-score of a dimension again after a failed attempt (model call)",
  "tidy-idea": "Regenerate the idea title and summary (model call)",
};

const VERB: Record<Kind, string> = { navigate: "Go to", click: "Click", type: "Type into", focus: "Focus", select: "Select in" };

/** What will happen, from the anchor and kind (not from the model's text). */
export function describeAction(a: Pick<UiAction, "kind" | "anchor">): string {
  const p = parseAnchor(a.anchor);
  const human = p?.area === "btn" ? BTN_LABELS[p.id] : undefined;
  return `${VERB[a.kind]} ${a.anchor}${human ? ` (${human})` : ""}`;
}
