import { useEffect, useRef, type InputHTMLAttributes, type ReactNode, type Ref } from "react";

export interface CheckboxProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "children"> {
  /** Mixed state (select-all with a partial selection). Display only; the user's click still toggles checked. */
  indeterminate?: boolean;
  /** Visible label. Without it, pass `aria-label`. */
  label?: ReactNode;
  ref?: Ref<HTMLInputElement>;
}

/** Native checkbox in the accent colour. The wrapper grows to a 44px touch target under 640px. */
export function Checkbox({ indeterminate = false, label, className = "", ref, ...rest }: CheckboxProps) {
  const inner = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (inner.current) inner.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return (
    <label className={`mye-check ${className}`.trim()} data-disabled={rest.disabled ? "true" : undefined}>
      <input
        ref={(el) => {
          inner.current = el;
          if (typeof ref === "function") ref(el);
          else if (ref) ref.current = el;
        }}
        type="checkbox"
        className="mye-check-input"
        {...rest}
      />
      {label ? <span className="mye-check-label">{label}</span> : null}
    </label>
  );
}
