import type { ReactNode } from "react";
import { Icon, type IconName } from "./Icon.js";

export type BannerTone = "info" | "warn" | "danger" | "success";

export interface BannerProps {
  tone?: BannerTone;
  title?: ReactNode;
  children?: ReactNode;
  /** Right-aligned action, usually a Button. */
  action?: ReactNode;
  /** Override the tone's default icon. */
  icon?: IconName;
  /** `data-anchor` value. */
  anchor?: string;
  /** Live-region role. Defaults to `alert` for warn and danger, `status` otherwise. */
  role?: "status" | "alert";
  className?: string;
}

const ICON: Record<BannerTone, IconName> = { info: "info", warn: "alert-triangle", danger: "alert-circle", success: "check-circle" };

/** Inline notice. Danger and warn announce as `alert`; info and success as `status`. */
export function Banner({ tone = "info", title, children, action, icon, anchor, role, className = "" }: BannerProps) {
  const urgent = tone === "danger" || tone === "warn";
  return (
    <div className={`mye-banner ${className}`.trim()} data-tone={tone} role={role ?? (urgent ? "alert" : "status")} data-anchor={anchor}>
      <Icon name={icon ?? ICON[tone]} className="mye-banner-icon" />
      <div className="mye-banner-body">
        {title ? <p className="mye-banner-title">{title}</p> : null}
        {children}
      </div>
      {action ? <div className="mye-banner-action">{action}</div> : null}
    </div>
  );
}
