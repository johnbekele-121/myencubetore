// Anchors: the address space shared with agents (ui.action targets). Grammar and areas live in @mye/contracts.
// Every element an agent may act on must carry `data-anchor`, built here, never as a hand-typed string.
import { useMemo } from "react";
import { anchor, type Anchor, type AnchorArea } from "@mye/contracts";

export type AnchorProps = { "data-anchor": Anchor };

/**
 * Pure builder. Invalid anchors throw in dev/test (so bugs surface immediately);
 * in production they return `{}` so a bad id can never blank the page.
 */
export function anchorProps(area: AnchorArea, id: string | number, sub?: string | number): AnchorProps {
  try {
    return { "data-anchor": anchor(area, id, sub) };
  } catch (err) {
    if (import.meta.env.DEV) throw err;
    return {} as AnchorProps;
  }
}

/** `<button {...useAnchor("btn", "new-idea")}>`. */
export function useAnchor(area: AnchorArea, id: string | number, sub?: string | number): AnchorProps {
  return useMemo(() => anchorProps(area, id, sub), [area, id, sub]);
}

export { ANCHOR_REGISTRY, SHELL_ANCHORS, areasInUse, type AnchorEntry } from "./registry";
export { anchorWrites, describeAction, isRefusedAnchor } from "./writes";
