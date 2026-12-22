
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
}

/** Left-nav stages. */
export const STAGE_NAV: NavItem[] = [
  { id: "workspace", label: "Workspace", area: "stage", to: () => "/" },
  { id: "desk", label: "Agent desk", area: "stage", to: (i) => `/ideas/${i}/desk`, needsIdea: true },
  { id: "report", label: "Report", area: "stage", to: (i) => `/ideas/${i}/report`, needsIdea: true },
  { id: "versions", label: "Versions", area: "stage", to: (i) => `/ideas/${i}/versions`, needsIdea: true },
  { id: "qa", label: "Q&A", area: "stage", to: (i) => `/ideas/${i}/qa`, needsIdea: true },
  { id: "prototype", label: "Prototype", area: "stage", to: (i) => `/ideas/${i}/prototype`, needsIdea: true },
  { id: "plan", label: "Build plan", area: "stage", to: (i) => `/ideas/${i}/plan`, needsIdea: true },
  { id: "launch", label: "Launch", area: "stage", to: (i) => `/ideas/${i}/launch`, needsIdea: true },
];

/** Top-bar tabs. */
export const TOP_NAV: NavItem[] = [
  { id: "profile", label: "Profile", area: "tab", to: () => "/profile" },
  { id: "settings", label: "Settings", area: "tab", to: () => "/settings" },
];
