// Pure helpers for the guided intake: what is filled, what can be skipped, how drafts map to answers and how errors read.
import type { IdeaBrief, IntakeAnswer, IntakeExchange, IntakeField, IntakeQuestion, IntakeState } from "../../api/client";
import { ApiError } from "../../api/client";

export type BriefKey = keyof IdeaBrief;

/** Brief fields in reading order. Problem, customer and payer are required. */
export const BRIEF_FIELDS: { key: BriefKey; label: string; required: boolean }[] = [
  { key: "problem", label: "Problem", required: true },
  { key: "customer", label: "Customer", required: true },
  { key: "payer", label: "Payer", required: true },
  { key: "solution", label: "Solution", required: false },
  { key: "revenueModel", label: "Revenue model", required: false },
  { key: "stage", label: "Stage", required: false },
  { key: "traction", label: "Traction", required: false },
  { key: "differentiation", label: "Differentiation", required: false },
  { key: "whyNow", label: "Why now", required: false },
];

const ITEMS: IntakeField[] = ["market", "funding", ...BRIEF_FIELDS.map((f) => f.key)];
const REQUIRED: IntakeField[] = ["problem", "customer", "payer", "market", "funding"];

/** Nine brief fields plus market and funding. */
export const TOTAL_ITEMS = ITEMS.length;

export const FUNDING = ["bootstrapped", "angel", "vc", "grant"] as const;
export const FUNDING_LABEL: Record<(typeof FUNDING)[number], string> = { bootstrapped: "Bootstrapped", angel: "Angel", vc: "Venture capital", grant: "Grant" };

/** Items not yet filled, from the server's `missing` list (an `unknown` answer counts as filled). */
export const openItems = (state: Pick<IntakeState, "missing">): IntakeField[] => state.missing.filter((f) => ITEMS.includes(f));
export const filledCount = (state: Pick<IntakeState, "missing">): number => TOTAL_ITEMS - openItems(state).length;

/** Required items are all filled but optional ones remain, so "Skip the rest" makes sense. */
export function canSkipRest(state: Pick<IntakeState, "status" | "missing">): boolean {
  if (state.status !== "ask") return false;
  const open = openItems(state);
  return open.length > 0 && !open.some((f) => REQUIRED.includes(f));
}

export const pendingOf = (state: IntakeState | undefined): IntakeExchange[] => (state?.exchanges ?? []).filter((x) => !x.answer);
export const answeredOf = (state: IntakeState | undefined): IntakeExchange[] => (state?.exchanges ?? []).filter((x) => x.answer);

/* ---------- drafts: the founder's typed but unsent answers ---------- */

export interface Draft {
  selected: string[];
  text: string;
}
export type Drafts = Record<string, Draft>;
/** Identity of a question: its id plus a hash of its text, kind and option values. A replaced question that reuses an id gets a new key, so an old draft never attaches to it. */
export function draftKey(q: Pick<IntakeQuestion, "id" | "text" | "kind" | "options">): string {
  const src = JSON.stringify([q.text, q.kind, q.options.map((o) => o.value)]);
  let h = 5381;
  for (let i = 0; i < src.length; i++) h = ((h * 33) ^ src.charCodeAt(i)) >>> 0;
  return `${q.id}-${h.toString(36)}`;
}

export const EMPTY_DRAFT: Draft = { selected: [], text: "" };
const MAX_DRAFTS = 20;

export const isComplete = (d: Draft | undefined): boolean => !!d && (d.selected.length > 0 || d.text.trim().length > 0);

export function toAnswer(questionId: string, d: Draft): IntakeAnswer {
  const text = d.text.trim();
  return { questionId, ...(d.selected.length ? { selected: d.selected } : {}), ...(text ? { text } : {}) } as IntakeAnswer;
}

export const fromAnswer = (a: IntakeAnswer | undefined): Draft => ({ selected: a && "selected" in a && a.selected ? [...a.selected] : [], text: a && "text" in a && a.text ? a.text : "" });

/** Drafts are stored as JSON in sessionStorage; anything malformed is dropped. */
export function parseDrafts(raw: string): Drafts {
  try {
    const v: unknown = JSON.parse(raw || "{}");
    if (typeof v !== "object" || v === null || Array.isArray(v)) return {};
    const out: Drafts = {};
    for (const [id, d] of Object.entries(v as Record<string, unknown>).slice(0, MAX_DRAFTS)) {
      if (!/^q[0-9]{1,2}-[a-z0-9]{1,8}$/.test(id) || typeof d !== "object" || d === null) continue;
      const { selected, text } = d as Record<string, unknown>;
      out[id] = { selected: Array.isArray(selected) ? selected.filter((s): s is string => typeof s === "string").slice(0, 6) : [], text: typeof text === "string" ? text.slice(0, 1000) : "" };
    }
    return out;
  } catch {
    return {};
  }
}

export const stringifyDrafts = (d: Drafts): string => (Object.keys(d).length ? JSON.stringify(d) : "");

/* ---------- errors ---------- */

export interface Failure {
  title: string;
  message: string;
}

/** Plain-language text for a failed intake call. The answers are kept server-side, so every model failure can simply be retried. */
export function failureOf(e: unknown): Failure {
  if (e instanceof ApiError) {
    if (e.status === 429) return { title: "Daily token budget reached", message: "Raise it in Settings, under Budget and limits, then try again. Your answers are kept." };
    if (e.status === 503) return { title: "No model is available", message: "Check the provider in Settings, then try again. Your answers are kept." };
    if (e.status === 502 || e.status === 504) return { title: "The model did not answer", message: "Your answers are kept. Try again in a moment." };
    if (e.status === 422) return { title: "That answer was not accepted", message: [e.error, ...e.messages].join(": ") };
    if (e.status === 0) return { title: "Could not reach the server", message: "Check that the app is running, then try again." };
    return { title: "Something went wrong", message: [e.error, ...e.messages].join(": ") };
  }
  return { title: "Something went wrong", message: e instanceof Error ? e.message : "Unexpected error" };
}
