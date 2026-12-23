import { useId, type ComponentPropsWithoutRef, type ElementType, type ReactNode } from "react";
import { Icon, type IconName } from "./Icon.js";

export function NavSection({ label, children }: { label?: ReactNode; children: ReactNode }) {
  const id = useId();
  return (
    <nav className="mye-nav-section" {...(label ? { "aria-labelledby": id } : { "aria-label": "Navigation" })}>
      {label ? (
        <h2 className="mye-nav-heading" id={id}>
          {label}
        </h2>
      ) : null}
      <ul className="mye-nav-list">{children}</ul>
    </nav>
  );
}

export type NavItemProps<C extends ElementType = "a"> = {
  /** Element or router link component to render. Default "a". */
  component?: C;
  active?: boolean;
  icon?: IconName;
  /** Count or short status at the end. */
  badge?: ReactNode;
  children: ReactNode;
} & Omit<ComponentPropsWithoutRef<C>, "component" | "children">;

export function NavItem<C extends ElementType = "a">({ component, active = false, icon, badge, children, className = "", ...rest }: NavItemProps<C> & { className?: string }) {
  const Tag: ElementType = component ?? "a";
  return (
    <li>
      <Tag className={`mye-nav-item ${className}`.trim()} aria-current={active ? "page" : undefined} data-active={active ? "true" : undefined} {...rest}>
        {icon ? <Icon name={icon} /> : null}
        <span className="mye-nav-label">{children}</span>
        {badge !== undefined ? <span className="mye-nav-badge">{badge}</span> : null}
      </Tag>
    </li>
  );
}
