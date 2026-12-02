import type { JSX } from "react";

import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

import {
  cardQuestion,
  formProblems,
  otherNote,
  inlineImageSource,
  pickFormOption,
  setFormCard,
  setFormOther,
  setFormText,
  spansText,
  type AskForm,
  type ChoiceField,
  type FormBlock,
  type FormDraft,
  type FormSpan,
  type SwipeCard,
  type TextField,
} from "../../runtime/ask-form";
import { ChoiceMark, fieldClass, rowClass } from "./dialog-controls";

// Draws omp's `ask` form from the inert model of runtime/ask-form.ts. Nothing
// from the agent's markup reaches the page as markup: only the allowlisted
// shapes below, as React text, and an inline raster picture. A control the
// agent gave no name is never drawn (it submits nothing).

const TEXT_INPUT_TYPES: Record<string, string> = {
  text: "text", email: "email", url: "url", tel: "tel", search: "search", password: "password", number: "number",
  range: "number", date: "date", time: "time", "datetime-local": "datetime-local", month: "month", week: "week",
};

const SPAN_CLASS = { code: "rounded bg-surface-3 px-1 font-mono text-[0.9em]", strong: "font-semibold", em: "italic", mark: "rounded bg-primary/20 px-0.5" } as const;

function Spans({ spans }: { spans: readonly FormSpan[] }): JSX.Element {
  return (
    <>
      {spans.map((span, index) => (
        <span key={index} className={span.style ? SPAN_CLASS[span.style] : undefined}>{span.text}</span>
      ))}
    </>
  );
}

const WRAP = "break-words [overflow-wrap:anywhere] whitespace-pre-line";

function Block({ block }: { block: Exclude<FormBlock, { kind: "field" }> }): JSX.Element | null {
  switch (block.kind) {
    case "text":
      return block.heading ? (
        <p className={`text-body font-semibold text-foreground ${WRAP}`}><Spans spans={block.spans} /></p>
      ) : (
        <p className={`text-body text-foreground ${WRAP}`}><Spans spans={block.spans} /></p>
      );
    case "list": {
      const Tag = block.ordered ? "ol" : "ul";
      return (
        <Tag className={`space-y-1 pl-5 text-body text-foreground ${block.ordered ? "list-decimal" : "list-disc"}`}>
          {block.items.map((item, index) => <li key={index} className={WRAP}><Spans spans={item} /></li>)}
        </Tag>
      );
    }
    case "pre":
    case "mermaid":
      return (
        <pre className="max-h-[40dvh] overflow-auto whitespace-pre-wrap rounded-lg bg-surface-2 p-3 font-mono text-meta break-words [overflow-wrap:anywhere]">
          {block.kind === "pre" ? block.text : block.source}
        </pre>
      );
    case "table":
      return (
        <div className="overflow-x-auto rounded-lg bg-surface-2">
          <table className="w-full border-collapse text-meta">
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={rowIndex} className={rowIndex < block.headerRows ? "font-semibold" : undefined}>
                  {row.map((cell, cellIndex) => (
                    <td key={cellIndex} className={`border-b border-border/40 px-3 py-2 align-top ${WRAP}`}><Spans spans={cell} /></td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "image": {
      const src = inlineImageSource(block.src);
      return src ? (
        <img src={src} alt={block.alt} className="max-h-64 max-w-full rounded-lg object-contain" />
      ) : (
        <p className={`text-meta italic text-muted-foreground ${WRAP}`}>{block.alt ? `Picture: ${block.alt}` : "A picture is not shown here"}</p>
      );
    }
    case "svg":
      return <p className={`text-meta italic text-muted-foreground ${WRAP}`}>{block.alt ? `Diagram: ${block.alt}` : "A diagram is not shown here"}</p>;
  }
}

function ChoiceView({ field, index, form, draft, disabled, onChange }: {
  field: ChoiceField;
  index: number;
  form: AskForm;
  draft: FormDraft;
  disabled: boolean;
  onChange: (next: FormDraft) => void;
}): JSX.Element {
  const checked = draft.checked[index] ?? [];
  const label = spansText(field.label);
  const note = otherNote(field, draft.other[index] ?? "");
  return (
    <div className="space-y-2">
      {label ? <p className={`text-body font-medium text-foreground ${WRAP}`}>{label}{field.required ? " *" : ""}</p> : null}
      <div className="flex flex-col gap-2" role={field.multi ? "group" : "radiogroup"} aria-label={label || field.name}>
        {field.options.map((option, at) => {
          const on = checked.includes(at);
          return (
            <button
              key={at}
              type="button"
              role={field.multi ? "checkbox" : "radio"}
              aria-checked={on}
              disabled={disabled || option.disabled}
              className={rowClass}
              data-testid="extension-dialog-form-option"
              onClick={() => onChange(pickFormOption(draft, form, index, at))}
            >
              <ChoiceMark multi={field.multi} checked={on} />
              <span className={`min-w-0 flex-1 ${WRAP}`}><Spans spans={option.label} /></span>
            </button>
          );
        })}
      </div>
      {field.other ? (
        <Input
          value={draft.other[index] ?? ""}
          disabled={disabled}
          onChange={(e) => onChange(setFormOther(draft, form, index, e.currentTarget.value))}
          placeholder="Or write your own answer"
          aria-label={`Your own answer: ${label || field.name}`}
          className={`h-12 ${fieldClass}`}
          data-testid="extension-dialog-form-other"
        />
      ) : null}
      {note ? <p className="text-meta text-muted-foreground" role="status" data-testid="extension-dialog-form-other-note">{note}</p> : null}
    </div>
  );
}

function TextView({ field, index, draft, disabled, onChange }: {
  field: TextField;
  index: number;
  draft: FormDraft;
  disabled: boolean;
  onChange: (next: FormDraft) => void;
}): JSX.Element {
  const label = spansText(field.label);
  const value = draft.text[index] ?? field.value;
  const common = {
    value,
    disabled,
    placeholder: field.placeholder || undefined,
    "aria-label": label || field.name,
    "aria-required": field.required || undefined,
    maxLength: field.maxLength,
    "data-testid": "extension-dialog-form-input",
  };
  return (
    <div className="space-y-2">
      {label ? <p className={`text-body font-medium text-foreground ${WRAP}`}>{label}{field.required ? " *" : ""}</p> : null}
      {field.multiline ? (
        <Textarea
          {...common}
          rows={Math.min(Math.max(field.rows, 2), 10)}
          onChange={(e) => onChange(setFormText(draft, index, e.currentTarget.value))}
          className={`min-h-24 resize-none py-3 ${fieldClass}`}
        />
      ) : (
        <Input
          {...common}
          type={TEXT_INPUT_TYPES[field.type] ?? "text"}
          min={field.min}
          max={field.max}
          minLength={field.minLength}
          inputMode={field.type === "number" || field.type === "range" ? "decimal" : undefined}
          onChange={(e) => onChange(setFormText(draft, index, e.currentTarget.value))}
          className={`h-12 ${fieldClass}`}
        />
      )}
      {field.pattern ? (
        <p className={`text-meta text-muted-foreground ${WRAP}`} data-testid="extension-dialog-form-pattern">
          Expected format: {field.pattern.length > 80 ? `${field.pattern.slice(0, 79)}…` : field.pattern}
        </p>
      ) : null}
    </div>
  );
}

function CardView({ card, index, draft, disabled, onChange }: {
  card: SwipeCard;
  index: number;
  draft: FormDraft;
  disabled: boolean;
  onChange: (next: FormDraft) => void;
}): JSX.Element {
  const verdict = draft.cards[index];
  const side = "pressable min-h-12 min-w-0 flex-1 rounded-lg px-4 py-2 text-ui font-semibold break-words [overflow-wrap:anywhere] disabled:opacity-60";
  return (
    <section className="space-y-3 rounded-xl bg-surface-2 p-3" aria-label={cardQuestion(card)}>
      {card.blocks.map((block, at) => (block.kind === "field" ? null : <Block key={at} block={block} />))}
      <div className="flex gap-2">
        <button
          type="button"
          aria-pressed={verdict === false}
          disabled={disabled}
          data-testid="extension-dialog-form-card-no"
          className={`${side} ${verdict === false ? "bg-primary text-primary-foreground" : "bg-surface-3 text-foreground"}`}
          onClick={() => onChange(setFormCard(draft, index, false))}
        >
          {card.no}
        </button>
        <button
          type="button"
          aria-pressed={verdict === true}
          disabled={disabled}
          data-testid="extension-dialog-form-card-yes"
          className={`${side} ${verdict === true ? "bg-primary text-primary-foreground" : "bg-surface-3 text-foreground"}`}
          onClick={() => onChange(setFormCard(draft, index, true))}
        >
          {card.yes}
        </button>
      </div>
      {card.name ? null : <p className="text-meta text-muted-foreground">This card has no name, so its answer is not sent.</p>}
    </section>
  );
}

export function AskFormView({ form, draft, disabled, onChange }: {
  form: AskForm;
  draft: FormDraft;
  disabled: boolean;
  onChange: (next: FormDraft) => void;
}): JSX.Element {
  const problems = formProblems(form, draft);
  const shown = Object.entries(problems).filter(([, message]) => message !== "Required" && message !== "Select at least one");
  return (
    <div className="space-y-4" data-testid="extension-dialog-form">
      {form.sections.map((section, sectionIndex) => (
        <section key={sectionIndex} className="space-y-3">
          {section.title.length ? (
            <p className={`text-caption font-medium text-muted-foreground ${WRAP}`}><Spans spans={section.title} /></p>
          ) : null}
          {section.blocks.map((block, blockIndex) => {
            if (block.kind !== "field") return <Block key={blockIndex} block={block} />;
            const { field, index } = block;
            if (!field.name) return null;
            const problem = problems[index];
            return (
              <div key={blockIndex} className="space-y-1">
                {field.kind === "choice" ? (
                  <ChoiceView field={field} index={index} form={form} draft={draft} disabled={disabled} onChange={onChange} />
                ) : (
                  <TextView field={field} index={index} draft={draft} disabled={disabled} onChange={onChange} />
                )}
                {problem && problem !== "Required" && problem !== "Select at least one" ? (
                  <p className="text-meta text-destructive" role="status">{problem}</p>
                ) : null}
              </div>
            );
          })}
        </section>
      ))}
      {form.cards.map((card, index) => (
        <CardView key={index} card={card} index={index} draft={draft} disabled={disabled} onChange={onChange} />
      ))}
      {shown.length ? <p className="text-meta text-muted-foreground">Some answers break the form's rules. You can still submit.</p> : null}
    </div>
  );
}
