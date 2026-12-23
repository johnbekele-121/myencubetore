import { useRef, type KeyboardEvent, type ReactNode } from "react";

export interface SegmentOption {
  id: string;
  label: ReactNode;
  /** Native tooltip. */
  title?: string;
  disabled?: boolean;
  /** `data-anchor` value for this option. */
  anchor?: string;
}

export interface SegmentedControlProps {
  /** Accessible name of the group. */
  label: string;
  options: SegmentOption[];
  value: string;
  onChange: (id: string) => void;
}

/** Single-choice switch (radiogroup). One tab stop; arrow keys move and select, Home/End jump. */
export function SegmentedControl({ label, options, value, onChange }: SegmentedControlProps) {
  const root = useRef<HTMLDivElement>(null);
  const enabled = options.filter((o) => !o.disabled);

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const at = enabled.findIndex((o) => o.id === value);
    let next = -1;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (at + 1) % enabled.length;
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = (at - 1 + enabled.length) % enabled.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = enabled.length - 1;
    const target = enabled[next];
    if (!target) return;
    e.preventDefault();
    onChange(target.id);
    root.current?.querySelector<HTMLElement>(`[data-seg="${CSS.escape(target.id)}"]`)?.focus();
  };

  const hasValue = enabled.some((o) => o.id === value);
  return (
    <div ref={root} className="mye-seg" role="radiogroup" aria-label={label} style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }} onKeyDown={onKey}>
      {options.map((o, i) => {
        const on = o.id === value;
        const stop = on || (!hasValue && i === options.findIndex((x) => !x.disabled));
        return (
          <button
            key={o.id}
            type="button"
            role="radio"
            aria-checked={on}
            tabIndex={stop ? 0 : -1}
            disabled={o.disabled}
            title={o.title}
            className="mye-seg-btn"
            data-seg={o.id}
            data-anchor={o.anchor}
            onClick={() => onChange(o.id)}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
