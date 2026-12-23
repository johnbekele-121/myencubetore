import type { ReactNode } from "react";
import { Icon } from "./Icon.js";

export interface TableColumn<Row> {
  id: string;
  header: ReactNode;
  cell: (row: Row) => ReactNode;
  /** Right-aligns the column and uses tabular numbers. */
  numeric?: boolean;
  /** CSS width, e.g. "8rem". */
  width?: string;
  /** Makes the header a sort button. */
  sortable?: boolean;
  /** Column holds the row's identifying text (rendered as a row header). */
  rowHeader?: boolean;
}

export interface TableSort {
  id: string;
  dir: "asc" | "desc";
}

export interface TableProps<Row> {
  columns: TableColumn<Row>[];
  rows: Row[];
  rowKey: (row: Row) => string;
  /** Accessible name of the table and its scroll region. */
  label: string;
  /** Shown in a single full-width row when there are no rows. */
  empty?: ReactNode;
  /** Keep the header visible while the page or container scrolls. */
  stickyHeader?: boolean;
  sort?: TableSort;
  onSort?: (id: string) => void;
  /** Marks a row as selected. */
  isSelected?: (row: Row) => boolean;
}

/** Dense data table inside a horizontal scroll container, so a narrow screen scrolls the table, never the page. */
export function Table<Row>({ columns, rows, rowKey, label, empty = "Nothing to show", stickyHeader = false, sort, onSort, isSelected }: TableProps<Row>) {
  return (
    <div className="mye-table-wrap" role="region" aria-label={label} tabIndex={0}>
      <table className="mye-table" data-sticky={stickyHeader ? "true" : undefined}>
        <thead>
          <tr>
            {columns.map((c) => {
              const active = sort?.id === c.id ? sort : undefined;
              return (
                <th
                  key={c.id}
                  scope="col"
                  data-numeric={c.numeric ? "true" : undefined}
                  style={c.width ? { width: c.width } : undefined}
                  aria-sort={c.sortable ? (active ? (active.dir === "asc" ? "ascending" : "descending") : "none") : undefined}
                >
                  {c.sortable ? (
                    <button type="button" className="mye-table-sort" onClick={() => onSort?.(c.id)}>
                      {c.header}
                      <Icon name={active ? (active.dir === "asc" ? "arrow-up" : "arrow-down") : "chevron-down"} size={12} />
                    </button>
                  ) : (
                    c.header
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr className="mye-table-empty">
              <td colSpan={columns.length}>{empty}</td>
            </tr>
          ) : (
            rows.map((row) => (
              <tr key={rowKey(row)} data-selected={isSelected?.(row) ? "true" : undefined}>
                {columns.map((c) =>
                  c.rowHeader ? (
                    <th key={c.id} scope="row" data-numeric={c.numeric ? "true" : undefined}>
                      {c.cell(row)}
                    </th>
                  ) : (
                    <td key={c.id} data-numeric={c.numeric ? "true" : undefined}>
                      {c.cell(row)}
                    </td>
                  ),
                )}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}
