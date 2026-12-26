import { useId, type ReactNode, type Ref } from "react";
import { Button } from "./Button.js";
import { Field } from "./Field.js";
import { Input } from "./Controls.js";

export interface QuestionOption {
  value: string;
  label: string;
  description?: string;
}

export interface QuestionValue {
  /** Option values. One at most for `single` and `text`. */
  selected: string[];
  /** Free text ("Other" or, for kind `text`, the answer itself). */
  text: string;
}

/** `data-*` attributes the caller wants on an inner element (the app passes `data-anchor`; this package never builds anchors). */
export type DataProps = Record<`data-${string}`, string | undefined>;

export interface QuestionCardProps {
  /** The question text. */
  question: ReactNode;
  /** One line on why it matters. */
  why?: ReactNode;
  kind: "single" | "multi" | "text";
  options?: readonly QuestionOption[];
  /** Show the free-text field besides the options. Always on for kind `text`. */
  allowOther?: boolean;
  selected: readonly string[];
  text: string;
  onChange: (next: QuestionValue) => void;
  disabled?: boolean;
  /** Collapsed: the question, the chosen answer and an Edit button. */
  answered?: boolean;
  onEdit?: () => void;
  /** Label of the free-text field. Default "Other" ("Your answer" for kind `text`). */
  otherLabel?: string;
  /** Show the free-text field above the options (the options then read as the alternative to typing). Default below. */
  otherFirst?: boolean;
  /** Text length cap of the free-text field. Default 1000. */
  maxLength?: number;
  /** Extra attributes per option input, e.g. `data-anchor`. */
  optionProps?: (value: string) => DataProps;
  /** Extra attributes for the free-text input. */
  otherProps?: DataProps;
  /** Extra attributes for the Edit button. */
  editProps?: DataProps;
  /** Small label above the question text (e.g. the kind of question). Open mode only. */
  eyebrow?: ReactNode;
  /** Content between the helper text and the options (e.g. the items the question is about). Open mode only. */
  intro?: ReactNode;
  /** Content under the whole card body (e.g. the action buttons). Open mode only. */
  footer?: ReactNode;
  /** Extra content under the options (e.g. a country select). It reads and writes the same value through the caller. */
  extra?: ReactNode;
  /** Display text of a selected value that is not one of `options` (answered mode). */
  formatValue?: (value: string) => string;
  className?: string;
  ref?: Ref<HTMLElement> | undefined;
}

/**
 * One question with choices. `single` is a radio group, `multi` a group of checkboxes, `text` a free-text answer with optional
 * suggestions. For `single` and `text` a typed text and a chosen option exclude each other; `multi` keeps both. The free-text
 * field is always rendered when allowed, so nothing moves when it is used. Knows nothing about what the question is about.
 */
export function QuestionCard({
  question,
  why,
  kind,
  options = [],
  allowOther = false,
  selected,
  text,
  onChange,
  disabled = false,
  answered = false,
  onEdit,
  otherLabel,
  maxLength = 1000,
  otherFirst = false,
  optionProps,
  otherProps,
  editProps,
  extra,
  eyebrow,
  intro,
  footer,
  formatValue,
  className = "",
  ref,
}: QuestionCardProps) {
  const uid = useId();
  const qid = `${uid}-q`;
  const whyId = why ? `${uid}-why` : undefined;
  const showOther = allowOther || kind === "text";
  const multi = kind === "multi";

  if (answered) {
    const labels = selected.map((v) => options.find((o) => o.value === v)?.label ?? formatValue?.(v) ?? v);
    const parts = [...labels, ...(text.trim() ? [text.trim()] : [])];
    return (
      <section ref={ref} className={`mye-qc ${className}`.trim()} data-state="answered" aria-labelledby={qid}>
        <p className="mye-qc-q" id={qid}>
          {question}
        </p>
        <div className="mye-qc-answer">
          <p className="mye-qc-answer-text">{parts.length ? parts.join(", ") : "No answer"}</p>
          {onEdit ? (
            <Button size="sm" variant="ghost" disabled={disabled} onClick={onEdit} aria-label={typeof question === "string" ? `Edit answer: ${question}` : "Edit answer"} {...editProps}>
              Edit
            </Button>
          ) : null}
        </div>
      </section>
    );
  }

  const otherNode = showOther ? (
      <div className="mye-qc-other">
        <Field label={otherLabel ?? (kind === "text" ? "Your answer" : "Other")}>
          <Input value={text} maxLength={maxLength} disabled={disabled} autoComplete="off" onChange={(e) => typed(e.target.value)} {...otherProps} />
        </Field>
      </div>
  ) : null;

  const toggle = (value: string) => {
    if (multi) onChange({ selected: selected.includes(value) ? selected.filter((v) => v !== value) : [...selected, value], text });
    else onChange({ selected: [value], text: "" });
  };
  const typed = (value: string) => onChange({ selected: multi ? [...selected] : [], text: value });

  return (
    <section ref={ref} className={`mye-qc ${className}`.trim()} data-state="open" aria-labelledby={qid} aria-describedby={whyId}>
      {eyebrow ? <div className="mye-qc-eyebrow">{eyebrow}</div> : null}
      <p className="mye-qc-q" id={qid}>
        {question}
      </p>
      {why ? (
        <p className="mye-qc-why" id={whyId}>
          {why}
        </p>
      ) : null}
      {intro ? <div className="mye-qc-intro">{intro}</div> : null}
      {otherFirst ? otherNode : null}
      {options.length ? (
        <div className="mye-qc-options" role={multi ? "group" : "radiogroup"} aria-labelledby={qid}>
          {options.map((o) => {
            const checked = selected.includes(o.value);
            const descId = o.description ? `${uid}-${o.value}-d` : undefined;
            return (
              <label key={o.value} className="mye-qc-opt" data-checked={checked ? "true" : undefined} data-disabled={disabled ? "true" : undefined} data-multi={multi ? "true" : undefined}>
                <input
                  className="mye-qc-input"
                  type={multi ? "checkbox" : "radio"}
                  name={uid}
                  value={o.value}
                  checked={checked}
                  disabled={disabled}
                  aria-describedby={descId}
                  onChange={() => toggle(o.value)}
                  {...optionProps?.(o.value)}
                />
                <span className="mye-qc-mark" aria-hidden="true" />
                <span className="mye-qc-text">
                  <span className="mye-qc-label">{o.label}</span>
                  {o.description ? (
                    <span className="mye-qc-desc" id={descId}>
                      {o.description}
                    </span>
                  ) : null}
                </span>
              </label>
            );
          })}
        </div>
      ) : null}
      {extra ? <div className="mye-qc-extra">{extra}</div> : null}
      {showOther && !otherFirst ? otherNode : null}
      {footer ? <div className="mye-qc-footer">{footer}</div> : null}
    </section>
  );
}
