import type { ButtonHTMLAttributes, Ref } from "react";
import { Spinner } from "./Spinner.js";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "sm" | "md";
  /** Shows a spinner and blocks clicks; keeps the button width stable. */
  loading?: boolean;
  /** Square button for a lone icon. Pass an aria-label. */
  iconOnly?: boolean;
  ref?: Ref<HTMLButtonElement>;
}

export function Button({ variant = "secondary", size = "md", loading = false, iconOnly = false, type = "button", disabled, children, className = "", ref, ...rest }: ButtonProps) {
  return (
    <button
      ref={ref}
      type={type}
      className={`mye-btn ${className}`.trim()}
      data-variant={variant}
      data-size={size}
      data-icon-only={iconOnly ? "true" : undefined}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading ? <Spinner size="sm" label="Working" /> : null}
      <span className="mye-btn-label">{children}</span>
    </button>
  );
}
