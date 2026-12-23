import type { MouseEvent, ReactNode } from "react";
import { Checkbox } from "./Checkbox.js";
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
  /** Label shown before the value in `stack` mode. Defaults to `header` when that is plain text. */
  label?: string;
}

export interface TableSort {
  id: string;
  dir: "asc" | "desc";
}

export interface RowProps {
  /** `data-anchor` value. */
  anchor?: string;
  onClick?: (e: MouseEvent<HTMLTableRowElement>) => void;
}

export interface TableSelection<Row> {
  /** Keys (from `rowKey`) of the checked rows. */
  selected: ReadonlySet<string> | readonly string[];
  /** Called with the next full key list. */
  onChange: (keys: string[]) => void;
  /** Accessible name of a row's checkbox. */
  rowLabel: (row: Row) => string;
  /** Rows that cannot be toggled. */
  isDisabled?: (row: Row) => boolean;
  /** Accessible name of the select-all checkbox. Default "Select all rows". */
  selectAllLabel?: string;
  /** Header content instead of the select-all checkbox (use when the selection is capped, e.g. pick two). */
  header?: ReactNode;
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
  /** Per-row anchor and click handler; the row is the agent target, not a cell wrapper. */
  rowProps?: (row: Row) => RowProps;
  /** Adds a checkbox column with a select-all header checkbox (indeterminate when partial). */
  selection?: TableSelection<Row>;
  /** Under 640px each row becomes a card of "label: value" pairs. Data stays in the DOM once. */
  stack?: boolean;
}

/** Dense data table inside a horizontal scroll container, so a narrow screen scrolls the table, never the page. */
export function Table<Row>({ columns, rows, rowKey, label, empty = "Nothing to show", stickyHeader = false, sort, onSort, isSelected, rowProps, selection, stack = false }: TableProps<Row>) {
  const picked = new Set<string>(selection ? Array.from(selection.selected) : []);
  const pickable = selection ? rows.filter((r) => !selection.isDisabled?.(r)) : [];
  const pickedCount = pickable.filter((r) => picked.has(rowKey(r))).length;
  const allOn = pickable.length > 0 && pickedCount === pickable.length;
  const toggleAll = () => selection?.onChange(allOn ? Array.from(picked).filter((k) => !pickable.some((r) => rowKey(r) === k)) : Array.from(new Set([...picked, ...pickable.map(rowKey)])));
  const toggleOne = (key: string, on: boolean) => selection?.onChange(on ? [...picked, key] : Array.from(picked).filter((k) => k !== key));
  const span = columns.length + (selection ? 1 : 0);
  return (
    <div className="mye-table-wrap" role="region" aria-label={label} tabIndex={0}>
      <table className="mye-table" data-sticky={stickyHeader ? "true" : undefined} data-stack={stack ? "true" : undefined}>
        <thead>
          <tr>
            {selection ? (
              <th scope="col" className="mye-table-check" data-select="true">
                {selection.header ?? <Checkbox aria-label={selection.selectAllLabel ?? "Select all rows"} checked={allOn} indeterminate={pickedCount > 0 && !allOn} disabled={pickable.length === 0} onChange={toggleAll} />}
              </th>
            ) : null}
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
              <td colSpan={span}>{empty}</td>
            </tr>
          ) : (
            rows.map((row) => {
              const key = rowKey(row);
              const rp = rowProps?.(row);
              const sel = isSelected?.(row) || (selection ? picked.has(key) : false);
              return (
                <tr
                  key={key}
                  data-selected={sel ? "true" : undefined}
                  data-clickable={rp?.onClick ? "true" : undefined}
                  data-anchor={rp?.anchor}
                  aria-selected={isSelected || selection ? sel : undefined}
                  onClick={rp?.onClick}
                >
                  {selection ? (
                    <td className="mye-table-check" data-select="true">
                      <Checkbox
                        aria-label={selection.rowLabel(row)}
                        checked={picked.has(key)}
                        disabled={selection.isDisabled?.(row)}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => toggleOne(key, e.target.checked)}
                      />
                    </td>
                  ) : null}
                  {columns.map((c) => {
                    const label = c.label ?? (typeof c.header === "string" ? c.header : undefined);
                    return c.rowHeader ? (
                      <th key={c.id} scope="row" data-numeric={c.numeric ? "true" : undefined} data-label={stack ? label : undefined}>
                        {c.cell(row)}
                      </th>
                    ) : (
                      <td key={c.id} data-numeric={c.numeric ? "true" : undefined} data-label={stack ? label : undefined}>
                        {c.cell(row)}
                      </td>
                    );
                  })}
                </tr>
              );
            })
          )}
        </tbody>
      </table>
    </div>
  );
}
