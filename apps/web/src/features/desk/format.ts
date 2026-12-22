// Formatting only: no arithmetic on tokens or cost.
import type { RunTotals } from "../../state/runStore";

export const formatTokens = (n: number): string => n.toLocaleString("en-US");

export const formatCost = (t: Pick<RunTotals, "costUsd" | "costKnown">): string => (t.costKnown ? `$${t.costUsd.toFixed(4)}` : "cost unknown");

export const formatDuration = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
