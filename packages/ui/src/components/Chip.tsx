import type { ButtonHTMLAttributes, ReactNode } from "react";

export interface ChipProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onChange"> {
  /** When defined, the chip is a toggle (aria-pressed). */
  selected?: boolean;
  children: ReactNode;
}

/** Small toggle/filter chip, e.g. scenario choices. Always a button, so it is keyboard reachable. */
export function Chip({ selected, children, className = "", type = "button", ...rest }: ChipProps) {
  return (
    <button type={type} className={`mye-chip ${className}`.trim()} aria-pressed={selected} data-selected={selected ? "true" : undefined} {...rest}>
      {children}
    </button>
  );
}
