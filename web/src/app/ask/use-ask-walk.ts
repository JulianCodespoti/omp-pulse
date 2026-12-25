import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { prefersReducedMotion } from "@/platform/appearance";

import { askQuestionAnswered, askQuestionNeedsAnswer, type AskDraft, type ExtensionAskQuestion } from "../../runtime/extension-dialogs";

/**
 * What the one button of a question sheet does now.
 *
 * WHY one button: the answers used to be pages with Next, a review page and
 * Submit, so two questions with their answers already picked took four taps,
 * and what led up to the second one was on another page. Now everything is one
 * text, and the button takes the reader through it: to the next question that
 * has not been on the screen, to one that was left open, and then it sends.
 * INVARIANT: it never sends while part of the text has not been on the screen.
 */
export type AskStep =
  /** `null`: the rest of the text, behind the last question. */
  | { kind: "read"; question: ExtensionAskQuestion | null }
  | { kind: "answer"; question: ExtensionAskQuestion }
  | { kind: "send"; blank: number };

/** Long enough on the screen to have been seen: a picture may still push it out. */
const SEEN_MS = 700;
const SLACK_PX = 12;
/** Of a screen, when the next question is further away than that. */
const STRIDE = 0.8;

const END = "\u0000end";
const NONE: ReadonlySet<string> = new Set();

function sectionOf(root: HTMLElement, id: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(`[data-ask-question="${CSS.escape(id)}"]`);
}

export interface AskWalk {
  /** For the element that holds the questions. */
  root: (element: HTMLElement | null) => void;
  step: AskStep;
  go: () => void;
  show: (question: ExtensionAskQuestion) => void;
  /** What is on the screen now has been read, however briefly it was there. */
  keep: () => void;
}

/** Of a blank question: a single choice that nobody made is worth a reminder, once: it can be left open on purpose. */
function isOpen(question: ExtensionAskQuestion): boolean {
  return !question.form?.card && !question.multi && question.options.length > 0;
}

export function useAskWalk(id: string | null, questions: readonly ExtensionAskQuestion[], draft: AskDraft): AskWalk {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [inView, setInView] = useState<{ id: string | null; parts: ReadonlySet<string> }>({ id: null, parts: NONE });
  const [seen, setSeen] = useState<{ id: string | null; parts: ReadonlySet<string> }>({ id: null, parts: NONE });
  const [reminded, setReminded] = useState<{ id: string | null; parts: ReadonlySet<string> }>({ id: null, parts: NONE });
  const ids = useMemo(() => questions.map((question) => question.id), [questions]);
  const latest = useRef({ id, ids });
  latest.current = { id, ids };

  useEffect(() => {
    const scroller = element?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
    if (!element || !scroller) return;
    let dwell: number | undefined;
    const measure = (): void => {
      const { id: now, ids: all } = latest.current;
      const box = scroller.getBoundingClientRect();
      const parts = new Set<string>();
      // No layout (a hidden page, a test): there is nothing to scroll to.
      const isFlat = box.height === 0;
      for (const question of all) {
        const section = sectionOf(element, question);
        const answers = section?.querySelector<HTMLElement>("[data-ask-answers]") ?? section;
        if (isFlat || (answers && answers.getBoundingClientRect().bottom <= box.bottom + SLACK_PX)) parts.add(question);
      }
      if (isFlat || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= SLACK_PX * 2) parts.add(END);
      setInView((last) => last.id === now && last.parts.size === parts.size && [...parts].every((part) => last.parts.has(part)) ? last : { id: now, parts });
      window.clearTimeout(dwell);
      dwell = window.setTimeout(() => {
        setSeen((last) => {
          const known = last.id === now ? last.parts : NONE;
          return [...parts].every((part) => known.has(part)) && last.id === now ? last : { id: now, parts: new Set([...known, ...parts]) };
        });
      }, SEEN_MS);
    };
    measure();
    scroller.addEventListener("scroll", measure, { passive: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(element);
    observer?.observe(scroller);
    return () => {
      window.clearTimeout(dwell);
      scroller.removeEventListener("scroll", measure);
      observer?.disconnect();
    };
  }, [element, id, ids]);

  const has = (part: string): boolean =>
    // Until it is measured, everything counts as there: most questions fit.
    inView.id !== id || inView.parts.has(part) || (seen.id === id && seen.parts.has(part));
  const step = ((): AskStep => {
    const unread = questions.find((question) => !has(question.id));
    if (unread) return { kind: "read", question: unread };
    if (!has(END)) return { kind: "read", question: null };
    const blank = questions.filter((question) => !askQuestionAnswered(question, draft));
    const wasReminded = (question: ExtensionAskQuestion): boolean => reminded.id === id && reminded.parts.has(question.id);
    // Cards nobody judged are left alone, but not a whole deck of them.
    const deck = blank.length === questions.length ? questions.filter((question) => question.form?.card) : [];
    const open = blank.find((question) => askQuestionNeedsAnswer(question, draft))
      ?? blank.find((question) => isOpen(question) && !wasReminded(question))
      ?? (deck.some(wasReminded) ? undefined : deck[0]);
    if (open) return { kind: "answer", question: open };
    return { kind: "send", blank: blank.length };
  })();

  const scrollTo = useCallback((target: HTMLElement | null, scroller: HTMLElement, stride: number): void => {
    const box = scroller.getBoundingClientRect();
    const furthest = scroller.scrollTop + box.height * stride;
    const top = target ? scroller.scrollTop + target.getBoundingClientRect().top - box.top - SLACK_PX : furthest;
    // jsdom has no scrollTo.
    scroller.scrollTo?.({ top: Math.min(top, furthest), behavior: prefersReducedMotion() ? "auto" : "smooth" });
  }, []);

  const show = useCallback((question: ExtensionAskQuestion): void => {
    if (!element) return;
    const section = sectionOf(element, question.id);
    const scroller = element.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
    if (!section || !scroller) return;
    scrollTo(section.querySelector<HTMLElement>("[data-ask-title]") ?? section, scroller, Infinity);
    section.querySelector<HTMLElement>("input,textarea,select")?.focus({ preventScroll: true });
  }, [element, scrollTo]);

  const go = (): void => {
    if (step.kind === "answer") {
      const part = step.question.id;
      setReminded((last) => ({ id, parts: new Set([...(last.id === id ? last.parts : NONE), part]) }));
      show(step.question);
      return;
    }
    const scroller = element?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
    if (step.kind !== "read" || !element || !scroller) return;
    const section = step.question && sectionOf(element, step.question.id);
    const top = scroller.getBoundingClientRect().top + SLACK_PX * 2;
    // What leads up to it first, then the question itself, and never past
    // anything that has not been on the screen.
    const next = section && [section, section.querySelector<HTMLElement>("[data-ask-title]"), section.querySelector<HTMLElement>("[data-ask-answers]")]
      .find((part) => part && part.getBoundingClientRect().top > top);
    scrollTo(next ?? null, scroller, STRIDE);
  };

  const keep = (): void => setSeen((last) => ({
    id, parts: new Set([...(last.id === id ? last.parts : NONE), ...(inView.id === id ? inView.parts : NONE)]),
  }));

  return { root: setElement, step, go, show, keep };
}
