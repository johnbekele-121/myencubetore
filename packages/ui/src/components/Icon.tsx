import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Circle,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Filter,
  GitBranch,
  HelpCircle,
  History,
  Info,
  LayoutDashboard,
  ListChecks,
  Lock,
  Menu as MenuIcon,
  MessageSquare,
  Minus,
  Monitor,
  Moon,
  MoreHorizontal,
  Network,
  PanelLeft,
  Pencil,
  Play,
  Plus,
  Quote,
  RefreshCw,
  Search,
  Settings,
  Sun,
  Trash2,
  Upload,
  User,
  X,
  type LucideIcon,
} from "lucide-react";
import type { SVGAttributes } from "react";

/** The one icon set (Lucide, ISC). Screens import `Icon` from @mye/ui and never from lucide-react directly. */
const ICONS = {
  "alert-circle": AlertCircle,
  "alert-triangle": AlertTriangle,
  "arrow-down": ArrowDown,
  "arrow-right": ArrowRight,
  "arrow-up": ArrowUp,
  agent: Bot,
  check: Check,
  "check-circle": CheckCircle2,
  "chevron-down": ChevronDown,
  "chevron-left": ChevronLeft,
  "chevron-right": ChevronRight,
  "chevron-up": ChevronUp,
  circle: Circle,
  copy: Copy,
  dashboard: LayoutDashboard,
  download: Download,
  edit: Pencil,
  "external-link": ExternalLink,
  file: FileText,
  filter: Filter,
  graph: Network,
  help: HelpCircle,
  history: History,
  info: Info,
  lock: Lock,
  menu: MenuIcon,
  minus: Minus,
  more: MoreHorizontal,
  moon: Moon,
  monitor: Monitor,
  "panel-left": PanelLeft,
  play: Play,
  plus: Plus,
  quote: Quote,
  questions: MessageSquare,
  refresh: RefreshCw,
  search: Search,
  settings: Settings,
  stages: ListChecks,
  sun: Sun,
  trash: Trash2,
  upload: Upload,
  user: User,
  version: GitBranch,
  x: X,
} satisfies Record<string, LucideIcon>;

export type IconName = keyof typeof ICONS;
export const ICON_NAMES = Object.keys(ICONS) as IconName[];

export interface IconProps extends Omit<SVGAttributes<SVGSVGElement>, "name"> {
  name: IconName;
  /** px, default 16. */
  size?: number;
  /** Accessible name. Omit for decorative icons (aria-hidden). */
  label?: string;
}

export function Icon({ name, size = 16, label, className = "", ...rest }: IconProps) {
  const Glyph = ICONS[name];
  return (
    <Glyph
      size={size}
      strokeWidth={1.75}
      className={`mye-icon ${className}`.trim()}
      {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
      {...rest}
    />
  );
}
