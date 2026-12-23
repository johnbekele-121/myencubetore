import { cloneElement, useId, type ReactElement, type ReactNode } from "react";

export interface FieldProps {
  label: ReactNode;
  hint?: ReactNode;
  /** Error text. Sets aria-invalid on the control and announces the message. */
  error?: ReactNode;
  required?: boolean;
  /** One form control (Input, Textarea, Select or a native element). Field wires id and aria attributes. */
  children: ReactElement<Record<string, unknown>>;
}

export function Field({ label, hint, error, required, children }: FieldProps) {
  const uid = useId();
  const id = (children.props["id"] as string | undefined) ?? `${uid}-control`;
  const hintId = hint ? `${uid}-hint` : undefined;
  const errorId = error ? `${uid}-error` : undefined;
  const describedBy = [children.props["aria-describedby"] as string | undefined, hintId, errorId].filter(Boolean).join(" ") || undefined;
  const control = cloneElement(children, {
    id,
    "aria-describedby": describedBy,
    ...(error ? { "aria-invalid": true } : {}),
    ...(required ? { "aria-required": true } : {}),
  });
  return (
    <div className="mye-field" data-invalid={error ? "true" : undefined}>
      <label className="mye-field-label" htmlFor={id}>
        {label}
        {required ? <span aria-hidden="true"> *</span> : null}
      </label>
      {control}
      {hint ? (
        <p className="mye-field-hint" id={hintId}>
          {hint}
        </p>
      ) : null}
      {error ? (
        <p className="mye-field-error" id={errorId} role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
