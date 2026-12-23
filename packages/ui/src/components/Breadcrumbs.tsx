import type { ReactNode } from "react";

export interface Crumb {
  id?: string;
  label: ReactNode;
  href?: string;
}

export interface BreadcrumbsProps {
  items: Crumb[];
  /** Render a link with your router. Default is a plain <a href>. */
  renderLink?: (crumb: Crumb, props: { className: string }) => ReactNode;
}

/** Trail ending in the current page (last item, aria-current). Items without href render as text. */
export function Breadcrumbs({ items, renderLink }: BreadcrumbsProps) {
  return (
    <nav aria-label="Breadcrumb" className="mye-crumbs">
      <ol>
        {items.map((c, i) => {
          const last = i === items.length - 1;
          const cls = "mye-crumb";
          return (
            <li key={c.id ?? i} {...(last ? { "aria-current": "page" as const } : {})}>
              {last || !c.href ? (
                <span className={cls}>{c.label}</span>
              ) : renderLink ? (
                renderLink(c, { className: cls })
              ) : (
                <a className={cls} href={c.href}>
                  {c.label}
                </a>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
