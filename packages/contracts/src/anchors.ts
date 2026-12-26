// Semantic anchors: the shared address space between the web app (data-anchor) and agents (ui.action).
// Must stay identical to the `anchor.pattern` in schemas/ui-action.schema.json (tested).
export const ANCHOR_AREAS = [
  "stage", "tab", "persona", "dim", "kpi", "finding", "flag", "assumption", "qa", "qa-input", "qa-submit",
  "source", "alt", "scn", "feat", "profile", "graph-node", "coverage", "btn", "verdict", "intake",
] as const;
export type AnchorArea = (typeof ANCHOR_AREAS)[number];
export type Anchor = `${AnchorArea}:${string}`;

const SEG = "[A-Za-z0-9_.-]+";
export const ANCHOR_PATTERN = `^(${ANCHOR_AREAS.join("|")}):${SEG}(:${SEG})?$`;
export const ANCHOR_RE = new RegExp(ANCHOR_PATTERN);

export function isAnchor(value: string): value is Anchor {
  return ANCHOR_RE.test(value);
}

/** Build an anchor and fail fast on anything the schema would reject. */
export function anchor(area: AnchorArea, id: string | number, sub?: string | number): Anchor {
  const a = sub === undefined ? `${area}:${id}` : `${area}:${id}:${sub}`;
  if (!isAnchor(a)) throw new Error(`invalid anchor: ${a}`);
  return a;
}

export interface ParsedAnchor {
  area: AnchorArea;
  id: string;
  sub?: string;
}

export function parseAnchor(a: string): ParsedAnchor | null {
  if (!isAnchor(a)) return null;
  const [area, id, sub] = a.split(":") as [AnchorArea, string, string | undefined];
  return sub === undefined ? { area, id } : { area, id, sub };
}
