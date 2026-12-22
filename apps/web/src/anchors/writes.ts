// Client-side safety net for navigator steps: the server's `requiresConfirm` is not trusted on its own.
// Read-only allowlist; everything else (every other btn:*, qa-submit:*, any type/select) counts as a write.
import { parseAnchor, type AnchorArea, type UiAction } from "@mye/contracts";

type Kind = UiAction["kind"];

/** Areas whose elements only show or reveal things (click / focus / navigate). */
const VIEW_AREAS: ReadonlySet<AnchorArea> = new Set<AnchorArea>(["stage", "tab", "persona", "dim", "kpi", "finding", "flag", "source", "assumption", "graph-node", "coverage", "qa", "qa-input", "verdict", "alt", "feat"]);

/** Buttons that only open, close or preview. */
const READ_ONLY_BTN = [/^new-idea$/, /^show-change$/, /^edit-score-[A-Za-z0-9_.-]+$/, /^merge-facts$/, /^edit-(prototype|plan)$/, /^open-chat$/, /^close-chat$/];

/** Chat's own controls: the executor never acts on them (it must not allow itself, or send a message for you). */
const REFUSED = new Set(["btn:chat-allow", "btn:chat-skip", "btn:chat-stop-steps", "btn:chat-input", "btn:send-chat", "btn:cancel-chat"]);

export const isRefusedAnchor = (anchor: string): boolean => REFUSED.has(anchor);

/** True when acting on this anchor may change data or send something outward. Unknown or invalid anchors count as writes. */
export function anchorWrites(anchor: string, kind: Kind): boolean {
  const p = parseAnchor(anchor);
  if (!p) return true;
  if (kind === "type" || kind === "select") return true;
  if (p.area === "btn") return !READ_ONLY_BTN.some((re) => re.test(p.id) && p.sub === undefined);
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
  "export-zip": "Download the launch bundle (zip)",
  "export-markdown": "Download the launch bundle (markdown)",
  "new-idea": "Open the new-idea form",
};

const VERB: Record<Kind, string> = { navigate: "Go to", click: "Click", type: "Type into", focus: "Focus", select: "Select in" };

/** What will happen, from the anchor and kind (not from the model's text). */
export function describeAction(a: Pick<UiAction, "kind" | "anchor">): string {
  const p = parseAnchor(a.anchor);
  const human = p?.area === "btn" ? BTN_LABELS[p.id] : undefined;
  return `${VERB[a.kind]} ${a.anchor}${human ? ` (${human})` : ""}`;
}
