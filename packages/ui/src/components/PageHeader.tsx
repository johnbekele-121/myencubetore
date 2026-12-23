import type { ReactNode } from "react";

export interface PageHeaderProps {
  title: ReactNode;
  /** One line: stage, version, last run. */
  description?: ReactNode;
  /** Primary and secondary buttons, right aligned (wrap below the title on phones). */
  actions?: ReactNode;
  /** Slot above the title: <Breadcrumbs />. */
  breadcrumbs?: ReactNode;
  /** Secondary row under the title, e.g. <Tabs /> or a Toolbar. */
  children?: ReactNode;
}

export function PageHeader({ title, description, actions, breadcrumbs, children }: PageHeaderProps) {
  return (
    <header className="mye-page-header">
      {breadcrumbs ? <div className="mye-page-crumbs">{breadcrumbs}</div> : null}
      <div className="mye-page-row">
        <div className="mye-page-text">
          <h1 className="mye-page-title">{title}</h1>
          {description ? <p className="mye-page-desc">{description}</p> : null}
        </div>
        {actions ? <div className="mye-page-actions">{actions}</div> : null}
      </div>
      {children ? <div className="mye-page-sub">{children}</div> : null}
    </header>
  );
}
