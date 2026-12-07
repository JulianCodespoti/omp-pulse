"use client";

import { useEffect, useRef, useState } from "react";
import type { ChangeEvent, JSX } from "react";

import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

import { askAnswerSummary, askCustomText, askPickedOptions, askQuestionNeedsAnswer, type AskDraft, type ExtensionAskQuestion } from "../../runtime/extension-dialogs";
import { Chip } from "../ui/Chip";
import { LinkedText } from "../ui/LinkedText";
import { AskBlocks } from "./AskBlocks";
import { ChoiceMark, OptionPreview, fieldClass, rowClass } from "./choice-parts";

export interface AskPagerProps {
  questions: readonly ExtensionAskQuestion[];
  draft: AskDraft;
  /** Page on screen: a question's index, or `questions.length` for the review page. */
  page: number;
  busy: boolean;
  /** The page changed (a swipe settled, or a review row was tapped). */
  onPage: (page: number) => void;
  onToggle: (question: ExtensionAskQuestion, label: string) => void;
  onCustom: (question: ExtensionAskQuestion, value: string) => void;
  /** "Other" was opened on a question. */
  onOther: (question: ExtensionAskQuestion) => void;
  /** Enter was pressed in a non-empty typed answer. */
  onEnter: (question: ExtensionAskQuestion) => void;
}

/** A swipe counts as settled once the track stops moving for this long. */
const SETTLE_MS = 80;

/**
 * The questions of one `ask` as pages in a scroll-snap track, so the browser
 * does the swiping. More than one question adds a review page that lists every
 * answer and jumps back to any of them. "Other" is a choice like the rest: it
 * reveals the text field, and choosing a listed option closes it again.
 */
export function AskPager({ questions, draft, page, busy, onPage, onToggle, onCustom, onOther, onEnter }: AskPagerProps): JSX.Element {
  const review = questions.length > 1;
  const pageCount = questions.length + (review ? 1 : 0);
  const track = useRef<HTMLDivElement | null>(null);
  const settleTimer = useRef<number | undefined>(undefined);
  const latest = useRef({ page, onPage, pageCount });
  latest.current = { page, onPage, pageCount };
  const inputs = useRef(new Map<string, HTMLInputElement | HTMLTextAreaElement>());
  const focusNext = useRef<string | null>(null);
  const [other, setOther] = useState<Readonly<Record<string, boolean>>>({});
  const isOther = (question: ExtensionAskQuestion): boolean => question.form?.allowCustom !== false
    && (question.options.length === 0 || (Object.hasOwn(other, question.id) ? other[question.id] === true : !!askCustomText(question, draft).trim()));

  // A page change that did not come from a swipe: bring the track to it.
  useEffect(() => {
    const el = track.current;
    if (!el || el.clientWidth === 0) return;
    const left = page * el.clientWidth;
    if (Math.abs(el.scrollLeft - left) < 2) return;
    const reduce = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollTo({ left, behavior: reduce ? "auto" : "smooth" });
  }, [page]);

  // Rotation or a keyboard resize changes the page width: keep the page.
  useEffect(() => {
    const el = track.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth > 0) el.scrollTo({ left: latest.current.page * el.clientWidth, behavior: "auto" });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => () => window.clearTimeout(settleTimer.current), []);

  useEffect(() => {
    const id = focusNext.current;
    if (id === null) return;
    focusNext.current = null;
    inputs.current.get(id)?.focus({ preventScroll: true });
  });

  const onScroll = (): void => {
    window.clearTimeout(settleTimer.current);
    settleTimer.current = window.setTimeout(() => {
      const el = track.current;
      if (!el || el.clientWidth === 0) return;
      const { page: current, onPage: report, pageCount: count } = latest.current;
      const index = Math.min(count - 1, Math.max(0, Math.round(el.scrollLeft / el.clientWidth)));
      if (index !== current) report(index);
    }, SETTLE_MS);
  };

  const toggle = (question: ExtensionAskQuestion, label: string): void => {
    if (!question.multi) setOther((all) => ({ ...all, [question.id]: false }));
    onToggle(question, label);
  };

  const toggleOther = (question: ExtensionAskQuestion): void => {
    if (isOther(question)) {
      setOther((all) => ({ ...all, [question.id]: false }));
      onCustom(question, "");
      return;
    }
    setOther((all) => ({ ...all, [question.id]: true }));
    focusNext.current = question.id;
    onOther(question);
  };

  return (
    <>
      <p className="sr-only" aria-live="polite">
        {page < questions.length && review ? `Question ${page + 1} of ${questions.length}` : review ? "Review your answers" : ""}
      </p>
      <div
        ref={track}
        onScroll={onScroll}
        data-testid="ask-pages"
        className="-mx-4 flex snap-x snap-mandatory items-start overflow-x-auto overscroll-x-contain touch-pan-x touch-pan-y [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {questions.map((question, index) => {
          const picked = askPickedOptions(question, draft);
          const custom = isOther(question) ? {
            ref: (node: HTMLInputElement | HTMLTextAreaElement | null) => {
              if (node) inputs.current.set(question.id, node);
              else inputs.current.delete(question.id);
            },
            value: askCustomText(question, draft),
            disabled: busy,
            onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => onCustom(question, event.currentTarget.value),
            placeholder: "Your answer",
            "aria-label": `Your own answer: ${question.question}`,
            "aria-required": question.form?.required || undefined,
            "data-testid": "extension-dialog-ask-custom",
          } : null;
          return (
            <div
              key={question.id}
              role="group"
              aria-roledescription="page"
              aria-label={review ? `Question ${index + 1} of ${questions.length}` : undefined}
              inert={index !== page}
              className="w-full shrink-0 snap-center snap-always px-4"
              data-testid="ask-page"
            >
              <section className="space-y-3" data-testid="extension-dialog-question">
                {question.header ? <Chip tone="accent">{question.header}</Chip> : null}
                <p className="whitespace-pre-wrap text-body font-medium text-foreground break-words [overflow-wrap:anywhere]">
                  {question.form ? question.question : <LinkedText text={question.question} />}
                </p>
                <AskBlocks blocks={question.blocks} />
                {question.multi && (!question.form || question.options.length > 0) ? (
                  <p className="text-meta text-muted-foreground">{question.form?.required ? "Pick at least one" : "Pick any, or submit none"}</p>
                ) : null}
                <div className="flex flex-col gap-2" role={question.multi ? "group" : "radiogroup"} aria-label={question.question}>
                  {question.options.map((option, optionIndex) => {
                    const checked = picked.includes(option.label) && (question.multi || custom === null);
                    return (
                      <div key={`${question.id}-${optionIndex}`}>
                        <button
                          type="button"
                          role={question.multi ? "checkbox" : "radio"}
                          aria-checked={checked}
                          disabled={busy}
                          className={rowClass}
                          data-testid="extension-dialog-ask-option"
                          onClick={() => toggle(question, option.label)}
                        >
                          <ChoiceMark multi={question.multi} checked={checked} />
                          <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
                            <span className="break-words [overflow-wrap:anywhere]">{option.label}</span>
                            {optionIndex === question.recommended ? (
                              <span className="text-meta font-medium text-primary-text">Recommended</span>
                            ) : null}
                            {option.description ? (
                              <span className="text-meta text-muted-foreground break-words [overflow-wrap:anywhere]">{option.description}</span>
                            ) : null}
                          </span>
                        </button>
                        <OptionPreview preview={option.preview} />
                      </div>
                    );
                  })}
                  {question.options.length > 0 && question.form?.allowCustom !== false ? (
                  <button
                    type="button"
                    role={question.multi ? "checkbox" : "radio"}
                    aria-checked={custom !== null}
                    disabled={busy}
                    className={rowClass}
                    data-testid="extension-dialog-ask-other"
                    onClick={() => toggleOther(question)}
                  >
                    <ChoiceMark multi={question.multi} checked={custom !== null} />
                    <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
                      <span>Other…</span>
                      <span className="text-meta text-muted-foreground">Type your own answer</span>
                    </span>
                  </button>
                  ) : null}
                  {custom && (question.form?.multiline ? (
                    <Textarea {...custom} rows={3} className={cn("min-h-24 resize-none py-3", fieldClass)} />
                  ) : (
                    <Input
                      {...custom}
                      type={question.form?.secret ? "password" : undefined}
                      autoComplete={question.form?.secret ? "off" : undefined}
                      onKeyDown={(e) => {
                        if (e.key !== "Enter" || e.repeat || e.nativeEvent.isComposing || !e.currentTarget.value.trim()) return;
                        if (question.form && !review) return;
                        e.preventDefault();
                        onEnter(question);
                      }}
                      enterKeyHint={review ? "next" : "done"}
                      className={cn("h-12", fieldClass)}
                    />
                  ))}
                </div>
              </section>
            </div>
          );
        })}
        {review ? (
          <div
            role="group"
            aria-roledescription="page"
            aria-label="Review your answers"
            inert={page !== questions.length}
            className="w-full shrink-0 snap-center snap-always px-4"
            data-testid="ask-page"
          >
            <section className="space-y-3" data-testid="extension-dialog-review">
              <p className="text-body font-medium text-foreground">Review your answers</p>
              <div className="flex flex-col gap-2">
                {questions.map((question, index) => {
                  const summary = askAnswerSummary(question, draft);
                  const missing = askQuestionNeedsAnswer(question, draft);
                  return (
                    <button
                      key={question.id}
                      type="button"
                      disabled={busy}
                      className={cn(rowClass, "flex-col items-start gap-1")}
                      data-testid="extension-dialog-review-item"
                      onClick={() => onPage(index)}
                    >
                      <span className="text-meta text-muted-foreground">{question.header ?? `Question ${index + 1}`}</span>
                      <span className="line-clamp-2 text-body break-words [overflow-wrap:anywhere]">{question.question}</span>
                      <span className={cn("text-body font-medium break-words [overflow-wrap:anywhere]", question.form?.multiline && "whitespace-pre-wrap", missing ? "text-danger" : "text-primary-text")}>
                        {missing ? "Needs an answer" : summary ?? "No selection"}
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
          </div>
        ) : null}
      </div>
    </>
  );
}
