import type { ReactNode } from "react";

export interface DataListItem {
  id?: string;
  label: ReactNode;
  value: ReactNode;
}

export interface DataListProps {
  items: DataListItem[];
  /** "inline": label left, value right on wide screens. "stacked": label above value. */
  layout?: "inline" | "stacked";
}

/** Label/value pairs as a description list. Values are already formatted. */
export function DataList({ items, layout = "inline" }: DataListProps) {
  return (
    <dl className="mye-datalist" data-layout={layout}>
      {items.map((it, i) => (
        <div className="mye-datalist-row" key={it.id ?? i}>
          <dt>{it.label}</dt>
          <dd>{it.value}</dd>
        </div>
      ))}
    </dl>
  );
}
