import type { ReactNode } from "react";
import { Stat } from "./components/Stat.js";

export { toneFor, type Tone } from "./tone.js";

export { Icon, ICON_NAMES, type IconName, type IconProps } from "./components/Icon.js";
export { Button, type ButtonProps } from "./components/Button.js";
export { Badge, Pill, type BadgeProps } from "./components/Badge.js";
export { Chip, type ChipProps } from "./components/Chip.js";
export { StatusDot, type StatusDotProps } from "./components/StatusDot.js";
export { Kbd } from "./components/Kbd.js";
export { Avatar, type AvatarProps } from "./components/Avatar.js";
export { ScoreBar, type ScoreBarProps } from "./components/ScoreBar.js";
export { Spinner } from "./components/Spinner.js";
export { Skeleton, type SkeletonProps } from "./components/Skeleton.js";

export { Card, type CardProps } from "./components/Card.js";
export { Stat, StatGroup, type StatProps } from "./components/Stat.js";
export { DataList, type DataListItem, type DataListProps } from "./components/DataList.js";
export { Table, type TableColumn, type TableProps, type TableSort, type TableSelection } from "./components/Table.js";
export { Checkbox, type CheckboxProps } from "./components/Checkbox.js";
export { SegmentedControl, type SegmentedControlProps, type SegmentOption } from "./components/SegmentedControl.js";
export { Banner, type BannerProps, type BannerTone } from "./components/Banner.js";
export { EmptyState } from "./components/EmptyState.js";
export { ErrorState, type ErrorStateProps } from "./components/ErrorState.js";

export { Input, Textarea, Select, type InputProps, type TextareaProps, type SelectProps } from "./components/Controls.js";
export { Field, type FieldProps } from "./components/Field.js";
export { Toolbar, ToolbarSpacer, type ToolbarProps } from "./components/Toolbar.js";
export { QuestionCard, type QuestionCardProps, type QuestionOption, type QuestionValue, type DataProps } from "./components/QuestionCard.js";
export { Tabs, type TabsProps, type TabItem } from "./components/Tabs.js";

export { AppFrame, type AppFrameProps } from "./components/AppFrame.js";
export { NavSection, NavItem, type NavItemProps } from "./components/Nav.js";
export { PageHeader, type PageHeaderProps } from "./components/PageHeader.js";
export { Breadcrumbs, type BreadcrumbsProps, type Crumb } from "./components/Breadcrumbs.js";

export { Dialog, type DialogProps } from "./components/Dialog.js";
export { ConfirmDialog, type ConfirmDialogProps } from "./components/ConfirmDialog.js";
export { Drawer, Sheet, type DrawerProps } from "./components/Drawer.js";
export { Menu, type MenuProps, type MenuItem } from "./components/Menu.js";
export { Tooltip, type TooltipProps } from "./components/Tooltip.js";
export { ToastProvider, useToast, type ToastInput } from "./components/Toast.js";

/** Report headline figure. Thin wrapper over Stat, kept for existing screens. */
export function Kpi({ value, label, isNew = false, anchor }: { value: ReactNode; label: ReactNode; isNew?: boolean; anchor?: string }) {
  return <Stat value={value} label={label} highlight={isNew} {...(anchor ? { anchor } : {})} />;
}
