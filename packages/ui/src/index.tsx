import type { HTMLAttributes, ReactNode } from "react";

import type { Tone } from "./tone.js";

export { toneFor, type Tone } from "./tone.js";
export { Button, type ButtonProps } from "./components/Button.js";
export { Chip, type ChipProps } from "./components/Chip.js";
export { Card, type CardProps } from "./components/Card.js";
export { Tabs, type TabsProps, type TabItem } from "./components/Tabs.js";
export { Avatar, type AvatarProps } from "./components/Avatar.js";
export { ScoreBar, type ScoreBarProps } from "./components/ScoreBar.js";
export { Badge, type BadgeProps } from "./components/Badge.js";
export { Dialog, type DialogProps } from "./components/Dialog.js";
export { ToastProvider, useToast, type ToastInput } from "./components/Toast.js";
export { Spinner } from "./components/Spinner.js";
export { EmptyState } from "./components/EmptyState.js";
export { ErrorState, type ErrorStateProps } from "./components/ErrorState.js";

export function Pill({ tone = "neutral", children }: { tone?: Tone; children: ReactNode }) {
  return (
    <span className="mye-pill" data-tone={tone}>
      {children}
    </span>
  );
}

export function Box({ children, className = "", ...rest }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={`mye-box ${className}`} {...rest}>
      {children}
    </div>
  );
}

export function Kpi({ value, label, isNew = false, anchor }: { value: ReactNode; label: ReactNode; isNew?: boolean; anchor?: string }) {
  return (
    <div className={`mye-kpi${isNew ? " is-new" : ""}`} data-anchor={anchor}>
      <b>{value}</b>
      <span>{label}</span>
    </div>
  );
}

export function Label({ children }: { children: ReactNode }) {
  return <p className="mye-label">{children}</p>;
}
