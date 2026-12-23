import type { InputHTMLAttributes, Ref, SelectHTMLAttributes, TextareaHTMLAttributes } from "react";
import { Icon } from "./Icon.js";

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  invalid?: boolean;
  ref?: Ref<HTMLInputElement>;
}

export function Input({ invalid, className = "", ref, ...rest }: InputProps) {
  return <input ref={ref} className={`mye-input ${className}`.trim()} aria-invalid={invalid || undefined} {...rest} />;
}

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  invalid?: boolean;
  ref?: Ref<HTMLTextAreaElement>;
}

export function Textarea({ invalid, className = "", rows = 4, ref, ...rest }: TextareaProps) {
  return <textarea ref={ref} rows={rows} className={`mye-input mye-textarea ${className}`.trim()} aria-invalid={invalid || undefined} {...rest} />;
}

export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  invalid?: boolean;
  ref?: Ref<HTMLSelectElement>;
}

/** Styled native select: the OS picker stays, so it works on touch and with a keyboard. */
export function Select({ invalid, className = "", children, ref, ...rest }: SelectProps) {
  return (
    <span className="mye-select">
      <select ref={ref} className={`mye-input ${className}`.trim()} aria-invalid={invalid || undefined} {...rest}>
        {children}
      </select>
      <Icon name="chevron-down" className="mye-select-icon" />
    </span>
  );
}
