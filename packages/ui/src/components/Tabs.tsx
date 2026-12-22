import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

export interface TabItem {
  id: string;
  label: ReactNode;
  disabled?: boolean;
  /** Panel content, rendered only while active. */
  content?: ReactNode;
  /** Extra attributes for the tab button, e.g. `{ "data-anchor": "tab:summary" }`. */
  tabProps?: Record<`data-${string}`, string>;
}

export interface TabsProps {
  items: TabItem[];
  /** Controlled value. */
  value?: string;
  defaultValue?: string;
  onChange?: (id: string) => void;
  /** Accessible name of the tablist. */
  label: string;
}

/** WAI-ARIA tabs with automatic activation: ArrowLeft/Right wrap, Home/End jump, disabled tabs are skipped. */
export function Tabs({ items, value, defaultValue, onChange, label }: TabsProps) {
  const uid = useId();
  const firstEnabled = items.find((i) => !i.disabled)?.id ?? "";
  const [inner, setInner] = useState(defaultValue ?? firstEnabled);
  const active = value ?? inner;
  const refs = useRef(new Map<string, HTMLButtonElement>());

  const select = (id: string) => {
    if (value === undefined) setInner(id);
    onChange?.(id);
    refs.current.get(id)?.focus();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const enabled = items.filter((i) => !i.disabled);
    if (!enabled.length) return;
    const at = enabled.findIndex((i) => i.id === active);
    let next: number;
    switch (e.key) {
      case "ArrowRight":
      case "ArrowDown":
        next = (at + 1) % enabled.length;
        break;
      case "ArrowLeft":
      case "ArrowUp":
        next = (at - 1 + enabled.length) % enabled.length;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = enabled.length - 1;
        break;
      default:
        return;
    }
    e.preventDefault();
    const target = enabled[next];
    if (target) select(target.id);
  };

  const current = items.find((i) => i.id === active);
  return (
    <div className="mye-tabs">
      <div role="tablist" aria-label={label} className="mye-tablist" onKeyDown={onKeyDown}>
        {items.map((t) => (
          <button
            key={t.id}
            ref={(el) => {
              if (el) refs.current.set(t.id, el);
              else refs.current.delete(t.id);
            }}
            role="tab"
            type="button"
            id={`${uid}-tab-${t.id}`}
            aria-selected={t.id === active}
            aria-controls={`${uid}-panel-${t.id}`}
            aria-disabled={t.disabled || undefined}
            disabled={t.disabled}
            tabIndex={t.id === active ? 0 : -1}
            className="mye-tab"
            onClick={() => select(t.id)}
            {...t.tabProps}
          >
            {t.label}
          </button>
        ))}
      </div>
      {current ? (
        <div role="tabpanel" id={`${uid}-panel-${current.id}`} aria-labelledby={`${uid}-tab-${current.id}`} tabIndex={0} className="mye-tabpanel">
          {current.content}
        </div>
      ) : null}
    </div>
  );
}
