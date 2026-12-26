import type { Ref } from "react";
import { Field, QuestionCard, Select } from "@mye/ui";
import type { IntakeQuestion as Question } from "../../api/client";
import { anchorProps } from "../../anchors";
import { COUNTRIES, countryName } from "../workspace/countries";
import type { Draft } from "./model";

export interface IntakeQuestionProps {
  question: Question;
  draft: Draft;
  onChange: (d: Draft) => void;
  disabled?: boolean;
  /** Collapsed to the question and answer. */
  answered?: boolean;
  onEdit?: () => void;
  ref?: Ref<HTMLElement>;
}

/** One intake question as a `QuestionCard`, with the app's anchors and, for a country question, the full country select. */
export function IntakeQuestion({ question: q, draft, onChange, disabled, answered, onEdit, ref }: IntakeQuestionProps) {
  const country = q.kind === "country";
  const kind = q.kind === "multi" ? "multi" : q.kind === "text" ? "text" : "single";
  const extra = country ? (
    <Field label={q.options.length ? "Another country" : "Country"}>
      <Select value={draft.selected[0] ?? ""} disabled={disabled} onChange={(e) => e.target.value && onChange({ selected: [e.target.value], text: "" })} {...anchorProps("intake", q.id, "country")}>
        <option value="">Choose a country…</option>
        {COUNTRIES.map((c) => (
          <option key={c.code} value={c.code}>
            {c.name} ({c.code})
          </option>
        ))}
      </Select>
    </Field>
  ) : undefined;
  return (
    <QuestionCard
      ref={ref}
      question={q.text}
      {...(q.why ? { why: q.why } : {})}
      kind={kind}
      options={q.options}
      allowOther={q.allowOther && !country}
      selected={draft.selected}
      text={draft.text}
      onChange={onChange}
      {...(disabled ? { disabled } : {})}
      {...(answered ? { answered } : {})}
      {...(onEdit ? { onEdit } : {})}
      {...(extra ? { extra } : {})}
      formatValue={countryName}
      optionProps={(v) => anchorProps("intake", q.id, v)}
      otherProps={anchorProps("intake", q.id, "other")}
      editProps={anchorProps("btn", "intake-edit", q.id)}
    />
  );
}
