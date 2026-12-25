import { useEffect, useRef, useState, type ChangeEvent, type HTMLInputTypeAttribute, type JSX } from "react";

import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

import { askKeyWords, askSpansText, sliceAskSpans, type AskBlock } from "../../runtime/ask-content";
import { askCustomText, askPickedOptions, type AskDraft, type ExtensionAskQuestion } from "../../runtime/extension-dialogs";
import { ChoiceMark, fieldClass } from "../chat/choice-parts";
import { Chip } from "../ui/Chip";
import { AskChoices } from "./AskChoices";
import { AskContent } from "./AskContent";
import { AskText } from "./AskText";

/**
 * The question. All of a short one is its title. In a long one the words that
 * ask are, on a line of their own when they are a sentence, and the rest is
 * text around them.
 */
export function AskTitle({ question, id }: { question: ExtensionAskQuestion; id?: string }): JSX.Element {
  const spans = question.title?.length ? question.title : [{ text: question.question }];
  const text = askSpansText(spans);
  const { from, to } = askKeyWords(text);
  const isSentence = from > 0 || /[.!?]["”’)]*$/u.test(text.slice(from, to));
  // A caption of a form is literal; an older ask has its links in the text.
  const part = (start: number, end: number) => <AskText spans={sliceAskSpans(spans, start, end)} isLiteral={!!question.form && !question.title?.length} />;
  return (
    <div id={id} role="heading" aria-level={2} data-ask-title className="select-text space-y-2 text-foreground">
      {from > 0 ? <p>{part(0, from)}</p> : null}
      {to < text.length && !isSentence ? (
        <p className="leading-snug"><span className="font-semibold">{part(from, to)}</span>{part(to, text.length)}</p>
      ) : (
        <>
          <p className="text-title font-semibold">{part(from, to)}</p>
          {to < text.length ? <p>{part(to, text.length)}</p> : null}
        </>
      )}
    </div>
  );
}

/** One checkbox is its own question; the words are not said twice. */
export function isLoneBox(question: ExtensionAskQuestion): boolean {
  return question.multi && question.options.length === 1 && question.options[0]!.label === question.question;
}

const INPUT_TYPES: Readonly<Record<string, { type?: HTMLInputTypeAttribute; inputMode?: "decimal" | "email" | "url" | "tel" }>> = {
  // Not type="number": it hides what was typed when it is not one yet.
  number: { inputMode: "decimal" }, range: { inputMode: "decimal" },
  email: { type: "email", inputMode: "email" }, url: { type: "url", inputMode: "url" }, tel: { type: "tel", inputMode: "tel" },
  date: { type: "date" }, time: { type: "time" }, month: { type: "month" }, week: { type: "week" }, "datetime-local": { type: "datetime-local" }, color: { type: "color" },
};

/** What the agent said an answer should look like. */
export function fieldHint(question: ExtensionAskQuestion): string | null {
  const form = question.form;
  if (!form) return null;
  const parts: string[] = [];
  if (form.min && form.max) parts.push(`${form.min} to ${form.max}`);
  else if (form.min) parts.push(`At least ${form.min}`);
  else if (form.max) parts.push(`At most ${form.max}`);
  if (form.minLength && form.maxLength) parts.push(`${form.minLength} to ${form.maxLength} characters`);
  else if (form.minLength) parts.push(`At least ${form.minLength} characters`);
  else if (form.maxLength) parts.push(`At most ${form.maxLength} characters`);
  if (!question.options.length && !form.required) parts.push("Optional");
  return parts.length ? parts.join(" · ") : null;
}

export interface AskFormProps {
  questions: readonly ExtensionAskQuestion[];
  /** What closes the form. */
  after?: readonly AskBlock[];
  draft: AskDraft;
  busy: boolean;
  root: (element: HTMLElement | null) => void;
  onToggle: (question: ExtensionAskQuestion, label: string) => void;
  onCustom: (question: ExtensionAskQuestion, value: string) => void;
  /** "Something else" was opened on a question. */
  onOther: (question: ExtensionAskQuestion) => void;
  /** Enter was pressed in a typed answer. */
  onEnter: (question: ExtensionAskQuestion) => void;
}

/**
 * The questions of one `ask` as the text the agent wrote: what led up to them,
 * each question with its answers under it, and what follows, in that order, on
 * one page. The daemon puts every word of the form somewhere in here.
 */
export function AskForm({ questions, after, draft, busy, root, onToggle, onCustom, onOther, onEnter }: AskFormProps): JSX.Element {
  const inputs = useRef(new Map<string, HTMLInputElement | HTMLTextAreaElement>());
  const focusNext = useRef<string | null>(null);
  const [other, setOther] = useState<Readonly<Record<string, boolean>>>({});
  const isOther = (question: ExtensionAskQuestion): boolean => question.form?.allowCustom !== false
    && (question.options.length === 0 || (Object.hasOwn(other, question.id) ? other[question.id] === true : !!askCustomText(question, draft).trim()));

  useEffect(() => {
    const id = focusNext.current;
    if (id === null) return;
    focusNext.current = null;
    inputs.current.get(id)?.focus({ preventScroll: true });
    inputs.current.get(id)?.scrollIntoView?.({ block: "nearest" });
  });

  const toggle = (question: ExtensionAskQuestion, label: string): void => {
    if (!question.multi) setOther((all) => ({ ...all, [question.id]: false }));
    onToggle(question, label);
  };

  const toggleOther = (question: ExtensionAskQuestion): void => {
    if (isOther(question)) {
      if (!question.multi) return inputs.current.get(question.id)?.focus();
      setOther((all) => ({ ...all, [question.id]: false }));
      onCustom(question, "");
      return;
    }
    setOther((all) => ({ ...all, [question.id]: true }));
    focusNext.current = question.id;
    onOther(question);
  };

  return (
    <div ref={root} data-testid="ask-form" className="space-y-6 text-body text-foreground">
      {questions.map((question, index) => {
        const picked = askPickedOptions(question, draft);
        const typing = isOther(question);
        const titleId = `ask-title-${question.id}`;
        const hint = fieldHint(question);
        const isBox = isLoneBox(question);
        const input = INPUT_TYPES[question.form?.kind ?? ""] ?? {};
        const custom = typing ? {
          ref: (node: HTMLInputElement | HTMLTextAreaElement | null) => {
            if (node) inputs.current.set(question.id, node);
            else inputs.current.delete(question.id);
          },
          value: askCustomText(question, draft),
          disabled: busy,
          onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => onCustom(question, event.currentTarget.value),
          placeholder: question.form?.placeholder ?? "Your answer",
          "aria-label": question.options.length ? `Your own answer: ${question.question}` : question.question,
          "aria-required": question.form?.required || undefined,
          "data-testid": "extension-dialog-ask-custom",
        } : null;
        return (
          <section
            key={question.id}
            data-ask-question={question.id}
            data-testid="extension-dialog-question"
            aria-labelledby={titleId}
            className={cn("space-y-3", index > 0 && !isBox && "border-t border-hairline pt-5")}
          >
            <AskContent blocks={question.before} className={isBox ? undefined : "pb-1"} />
            {question.header ? <Chip tone="accent">{question.header}</Chip> : null}
            <div className={cn("space-y-1", isBox && "sr-only")}>
              <AskTitle question={question} id={titleId} />
              {question.multi && !isBox ? (
                <p className="text-meta text-muted-foreground">{question.form?.required ? "Pick at least one" : "Pick any that apply"}</p>
              ) : null}
            </div>
            <AskContent blocks={question.blocks} />
            <div data-ask-answers className="flex flex-col gap-2" role={question.multi ? "group" : question.options.length ? "radiogroup" : undefined} aria-labelledby={titleId}>
              <AskChoices question={question} picked={typing && !question.multi ? [] : picked} isBusy={busy} onPick={(label) => toggle(question, label)} />
              {question.options.length > 0 && question.form?.allowCustom !== false ? (
                <button
                  type="button"
                  role={question.multi ? "checkbox" : "radio"}
                  aria-checked={typing}
                  disabled={busy}
                  className={cn(
                    "pressable flex min-h-12 w-full items-center gap-3 rounded-xl px-4 py-2 text-left text-body text-muted-foreground outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 motion-reduce:transition-none",
                    typing && "text-foreground",
                  )}
                  data-testid="extension-dialog-ask-other"
                  onClick={() => toggleOther(question)}
                >
                  <ChoiceMark multi={question.multi} checked={typing} />
                  Something else…
                </button>
              ) : null}
              {custom && (question.form?.multiline ? (
                <Textarea {...custom} rows={3} className={cn("min-h-24 resize-none py-3", fieldClass)} />
              ) : (
                <Input
                  {...custom}
                  type={question.form?.secret ? "password" : input.type}
                  inputMode={input.inputMode}
                  min={question.form?.min}
                  max={question.form?.max}
                  autoComplete={question.form?.secret ? "off" : undefined}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" || event.repeat || event.nativeEvent.isComposing || !event.currentTarget.value.trim()) return;
                    event.preventDefault();
                    onEnter(question);
                  }}
                  enterKeyHint={questions.length > 1 ? "next" : "done"}
                  className={cn("h-12", fieldClass)}
                />
              ))}
              {hint ? <p className="px-1 text-meta text-muted-foreground" data-testid="ask-hint">{hint}</p> : null}
            </div>
            <AskContent blocks={question.after} />
          </section>
        );
      })}
      {after?.length ? <AskContent blocks={after} className="border-t border-hairline pt-5" /> : null}
    </div>
  );
}
