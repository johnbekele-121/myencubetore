import type { IconName } from "@mye/ui";

export interface NavItem {
  id: string;
  label: string;
  /** Anchor is `${area}:${id}`. */
  area: "stage" | "tab";
  /** Path builder; ideaId is the current idea (or undefined). */
  to?: (ideaId: string | undefined) => string;
  /** Needs a selected idea to be usable. */
  needsIdea?: boolean;
  /** Placeholder for a later phase. */
  disabled?: boolean;
  icon?: IconName;
}

export interface NavGroup {
  id: "home" | "idea" | "build";
  /** Heading; the home group has none. */
  label?: string;
  items: NavItem[];
}

/** Sidebar stages. */
export const STAGE_NAV: NavItem[] = [
  { id: "workspace", label: "Workspace", area: "stage", to: () => "/", icon: "dashboard" },
  { id: "desk", label: "Agent desk", area: "stage", to: (i) => `/ideas/${i}/desk`, needsIdea: true, icon: "agent" },
  { id: "report", label: "Report", area: "stage", to: (i) => `/ideas/${i}/report`, needsIdea: true, icon: "file" },
  { id: "versions", label: "Versions", area: "stage", to: (i) => `/ideas/${i}/versions`, needsIdea: true, icon: "version" },
  { id: "qa", label: "Q&A", area: "stage", to: (i) => `/ideas/${i}/qa`, needsIdea: true, icon: "questions" },
  { id: "prototype", label: "Prototype", area: "stage", to: (i) => `/ideas/${i}/prototype`, needsIdea: true, icon: "play" },
  { id: "plan", label: "Build plan", area: "stage", to: (i) => `/ideas/${i}/plan`, needsIdea: true, icon: "stages" },
  { id: "launch", label: "Launch", area: "stage", to: (i) => `/ideas/${i}/launch`, needsIdea: true, icon: "arrow-right" },
];

const pick = (...ids: string[]) => STAGE_NAV.filter((i) => ids.includes(i.id));

export const NAV_GROUPS: NavGroup[] = [
  { id: "home", items: pick("workspace") },
  { id: "idea", label: "Due diligence", items: pick("desk", "report", "versions", "qa") },
  { id: "build", label: "Build", items: pick("prototype", "plan", "launch") },
];

/** Profile and Settings (bottom of the sidebar). */
export const TOP_NAV: NavItem[] = [
  { id: "profile", label: "Profile", area: "tab", to: () => "/profile", icon: "user" },
  { id: "settings", label: "Settings", area: "tab", to: () => "/settings", icon: "settings" },
];

/** Human page name for a path (breadcrumb, document title). */
export function pageName(pathname: string): string {
  const seg = pathname.split("/").filter(Boolean);
  if (seg.length === 0) return "Workspace";
  if (seg[0] === "profile") return "Profile";
  if (seg[0] === "settings") return "Settings";
  if (seg[0] === "ideas" && seg[2]) return STAGE_NAV.find((i) => i.id === seg[2])?.label ?? "Page not found";
  if (seg[0] === "ideas") return "Agent desk";
  return "Page not found";
}

/** Short, human idea title from the raw text: first line, collapsed whitespace, truncated. Never the id. */
export function shortTitle(raw: string | undefined, max = 40): string {
  const t = (raw ?? "").split("\n").find((l) => l.trim())?.replace(/\s+/g, " ").trim() ?? "";
  if (!t) return "Untitled idea";
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}
