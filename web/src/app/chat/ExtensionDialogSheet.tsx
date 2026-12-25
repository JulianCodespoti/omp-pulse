"use client";

import { Fragment, useEffect, useRef, useState } from "react";
import type { JSX } from "react";
import { FileTextIcon } from "lucide-react";

import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

import type { OmpSessionController } from "../../runtime/omp-session-controller";
import { startVisibleInterval } from "../../runtime/visible-interval";
import {
  askDraftComplete,
  askQuestionAnswered,
  askQuestionNeedsAnswer,
  askResponse,
  askUseOther,
  expireExtensionDialogs,
  setAskCustom,
  toggleAskOption,
  type AskDraft,
  type ExtensionDialog,
  type ExtensionDialogResponse,
} from "../../runtime/extension-dialogs";
import { AskPager } from "./AskPager";
import { ChoiceMark, OptionPreview, choiceList, rowClass } from "./choice-parts";
import { AskProgress } from "../ui/AskProgress";
import { useStoreValue } from "../store-hooks";
import { approvalSource, planPath } from "../../domain/approval-context";
import { askToolRunning } from "../../domain/ask-running";
import { displayOptionLabel } from "../../runtime/extension-dialogs";
import { BottomSheet, ConfirmSheet, SheetFooter } from "../ui/Sheet";
import { ErrorNotice } from "../ui/ErrorNotice";
import { LinkedText } from "../ui/LinkedText";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { useMeantPress } from "../ui/use-meant-press";

// Closing hides a question without answering it. Cancelling an `ask` (a
// whole form or any field of an older RPC ask) ends the turn and discards
// the answers. Use the quiet, twice-confirmed "Stop turn" for it, and only
// say "Skip" for unrelated extension prompts and plans. A permission has
// neither: cancelling one denies it, and "Deny" is already a choice.

const EMPTY_ASK: AskDraft = { selected: {}, custom: {} };

const SHEET_TITLE: Record<ExtensionDialog["method"], string> = {
  select: "Choose an option",
  confirm: "Confirm",
  input: "Answer needed",
  editor: "Edit text",
  ask: "Question",
};

/** A permission in two parts: its words, and what would run, which omp puts last. */
function splitCommand(title: string): [words: string, command?: string] {
  const found = /\s*^(?:Command|Arguments):\s?([\s\S]+)/m.exec(title);
  return found ? [title.slice(0, found.index), found[1]] : [title];
}

export interface ExtensionDialogSheetProps {
  controller: OmpSessionController;
  onPendingChange?: (prompt: string | null) => void;
  /** Show a file, here the plan under review. */
  onOpenPath?: (path: string) => void;
}

export function ExtensionDialogSheet({ controller, onPendingChange, onOpenPath }: ExtensionDialogSheetProps): JSX.Element | null {
  const store = controller.getStore();
  const pending = useStoreValue(store, (s) => s.extensionDialogs.pending);
  const closed = useStoreValue(store, (s) => s.extensionDialogs.closed);
  const sessionPath = useStoreValue(store, (s) => s.sessionPath);
  const owner = useRef(controller);
  const ownerEpoch = useRef(0);
  if (owner.current !== controller) { owner.current = controller; ownerEpoch.current += 1; }
  const questionKey = (requestId: string): string => JSON.stringify([ownerEpoch.current, sessionPath, requestId]);
  const [handoffs, setHandoffs] = useState<Record<string, "handoff" | "uncertain" | "stale">>({});

  // Include the owner in every draft/attempt key: request ids may be reused by
  // another session, and a late completion must never clear its draft or lock.
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [asks, setAsks] = useState<Record<string, AskDraft>>({});
  const [hiddenId, setHiddenId] = useState<string | null>(null);
  const [sendingId, setSendingId] = useState<string | null>(null);
  const inFlight = useRef(new Set<string>());
  const retained = useRef(new Map<string, symbol>());
  const [chosen, setChosen] = useState<{ id: string; index: number } | null>(null);
  const initialOption = useRef<HTMLButtonElement>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  // Which question's Stop turn confirmation is open; one tap ended the whole turn.
  const [confirmStopId, setConfirmStopId] = useState<string | null>(null);
  // Page on screen per multi-question ask (a question index, or the review page).
  const [pages, setPages] = useState<Record<string, number>>({});
  // omp aborts the whole turn when any field of an `ask` form is cancelled, so
  // every dialog raised while one runs must say "Stop turn".
  const askRunning = useStoreValue(store, (s) => askToolRunning(s.messages, s.streamingMessage));
  const currentPlan = useStoreValue(store, (s) => s.planMode?.planFilePath);
  const source = useStoreValue(store, (s) => {
    const asked = s.extensionDialogs.pending.find((entry) => entry.toolCallId || entry.parentToolCallId);
    return asked ? JSON.stringify([asked.id, approvalSource(asked, s.messages, s.streamingMessage)]) : null;
  });
  const [now, setNow] = useState(() => Date.now());
  // A dialog handed to the session is answered: it is never offered again as
  // the question to answer. Falling back to `pending[0]` once every dialog was
  // handed off put an omp >= 18.18.3 form's FIRST field back on screen after
  // the last answer (and between fields) until the turn ended.
  const answered = (entry: ExtensionDialog): boolean => !!entry.delivery || !!handoffs[questionKey(entry.id)];
  const unanswered = pending.filter((entry) => !answered(entry));
  // Still needs the user's eyes: an answer in flight, refused, or of unknown delivery.
  const troubled = pending.find((entry) => {
    const key = questionKey(entry.id);
    return sendingId === key || entry.delivery === "uncertain" || handoffs[key] === "uncertain"
      || (!!errors[key] && handoffs[key] !== "stale");
  });
  // Older RPC hosts send the next field just after a handoff. Keep that field
  // visible until then, but close a whole ask as soon as it is handed off.
  const lastAnswered = askRunning ? pending.findLast(answered) : undefined;
  const justAnswered = lastAnswered && (lastAnswered.method === "select" || lastAnswered.method === "input")
    && (lastAnswered.delivery === "handoff" || handoffs[questionKey(lastAnswered.id)] === "handoff")
    ? lastAnswered : undefined;
  const dialog = unanswered[0] ?? troubled ?? justAnswered ?? null;
  const dialogKey = dialog ? questionKey(dialog.id) : null;
  const open = dialogKey !== null && hiddenId !== dialogKey;
  const initialIndex = dialog?.initialIndex;
  const hasPending = unanswered.length > 0 || troubled !== undefined;

  useEffect(() => {
    setTexts({}); setAsks({}); setHandoffs({}); setErrors({}); setPages({});
    setHiddenId(null); setSendingId(null); setChosen(null);
    inFlight.current.clear();
    retained.current.clear();
  }, [controller]);

  useEffect(() => {
    // Absence during reconnect/navigation is not settlement. Only explicit
    // closed IDs for this session release retained values and attempt locks.
    const retired = new Set(closed.map((requestId) => JSON.stringify([ownerEpoch.current, sessionPath, requestId])).filter((key) => retained.current.has(key)));
    if (!retired.size) return;
    for (const key of retired) { retained.current.delete(key); inFlight.current.delete(key); }
    const discard = <T,>(all: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(all).filter(([key]) => !retired.has(key)));
    setTexts(discard); setAsks(discard); setHandoffs(discard); setErrors(discard); setPages(discard);
    setSendingId((key) => key && retired.has(key) ? null : key);
    setChosen((value) => value && retired.has(value.id) ? null : value);
    setHiddenId((key) => key && retired.has(key) ? null : key);
  }, [closed, sessionPath, controller]);

  // Only the question, never an input value, answer or editor prefill.
  const prompt = hasPending && dialog
    ? dialog.questions?.[dialogKey ? pages[dialogKey] ?? 0 : 0]?.question || dialog.title || "Question waiting"
    : null;
  useEffect(() => {
    onPendingChange?.(prompt);
  }, [prompt, onPendingChange]);

  // omp answers a timed dialog itself when time runs out (and says so with a
  // cancel); drop it locally too, and tick the countdown once a second.
  const expiresAt = dialog?.expiresAt ?? null;
  useEffect(() => {
    if (expiresAt === null) return;
    // Visible-only; showing the page ticks (and expires) at once.
    return startVisibleInterval(() => {
      const at = Date.now();
      setNow(at);
      if (at >= expiresAt) store.getState().setExtensionDialogs((state) => expireExtensionDialogs(state, at));
    }, 1000, { tickOnShow: true });
  }, [expiresAt, store]);

  // Header banner and notification taps reopen a hidden question.
  useEffect(() => {
    const show = (): void => setHiddenId(null);
    window.addEventListener("extension-dialog:show", show);
    return () => {
      window.removeEventListener("extension-dialog:show", show);
    };
  }, []);

  useEffect(() => {
    if (!open || initialIndex === undefined) return;
    // Wait for the sheet's own initial focus before moving to omp's hint.
    // Refocusing on a countdown tick would steal focus from option previews.
    const frame = window.requestAnimationFrame(() => {
      const button = initialOption.current;
      if (!button || button.disabled) return;
      button.focus({ preventScroll: true });
      button.scrollIntoView({ block: "nearest" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, dialogKey, initialIndex]);

  const onlyIfMeant = useMeantPress();

  if (!dialog || dialogKey === null) return null;
  const stopsTurn = dialog.method === "ask" || askRunning;
  const permission = dialog.approval === true && !dialog.planFilePath;
  const [words, command] = permission ? splitCommand(dialog.title) : [dialog.title];
  const id = dialogKey;
  const plan = onOpenPath ? planPath(dialog, sessionPath, currentPlan) : null;
  const [sourceId, sourceText]: [string?, (string | null)?] = source ? JSON.parse(source) : [];
  const capacityBlocked = !retained.current.has(id) && retained.current.size >= 64;
  const busy = capacityBlocked || sendingId === id || inFlight.current.has(id) || handoffs[id] !== undefined || dialog.delivery !== undefined;
  const text = texts[id] ?? (dialog.method === "editor" ? dialog.prefill ?? "" : "");
  const ask = asks[id] ?? EMPTY_ASK;
  const secondsLeft = expiresAt === null ? null : Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const questions = dialog.questions ?? [];
  const multiAsk = dialog.method === "ask" && questions.length > 1;
  const page = Math.min(pages[id] ?? 0, multiAsk ? questions.length : 0);
  const goTo = (next: number): void => {
    if (retain()) setPages((all) => ({ ...all, [id]: next }));
  };

  const retain = (): symbol | undefined => {
    const existing = retained.current.get(id);
    if (existing) return existing;
    if (retained.current.size >= 64) return undefined;
    const ticket = Symbol();
    retained.current.set(id, ticket);
    return ticket;
  };

  const send = async (response: ExtensionDialogResponse): Promise<void> => {
    if (busy || inFlight.current.has(id)) return;
    const ticket = retain();
    if (!ticket) return;
    inFlight.current.add(id);
    setSendingId(id);
    setErrors((all) => ({ ...all, [id]: "" }));
    try {
      await controller.answerExtensionDialog(dialog.id, response, sessionPath);
      if (owner.current !== controller || retained.current.get(id) !== ticket) return;
      setHandoffs((all) => ({ ...all, [id]: "handoff" }));
    } catch (e: unknown) {
      if (owner.current !== controller || retained.current.get(id) !== ticket) return;
      const status = typeof e === "object" && e !== null && "status" in e ? e.status : undefined;
      const code = typeof e === "object" && e !== null && "code" in e ? e.code : undefined;
      const failure = code === "answer_retryable" ? null : status === 409 ? "stale"
        : typeof status !== "number" || status >= 500 ? "uncertain" : null;
      if (failure) setHandoffs((all) => ({ ...all, [id]: failure }));
      setErrors((all) => ({ ...all, [id]: `${failure === "uncertain" ? "It may not have arrived. Your answer is kept. " : ""}${humanizeDaemonError(e)}` }));
    } finally {
      if (owner.current === controller && retained.current.get(id) === ticket) {
        inFlight.current.delete(id);
        setSendingId((current) => (current === id ? null : current));
      }
    }
  };

  // Footers: a quiet way out sized to its label, and one filled button taking
  // the rest, so the pair never overflows the edge at 150% text.
  const footer = (() => {
    // Quiet on purpose: Stop turn ends the agent's turn, so it must never sit
    // beside Submit at the same weight. A second, confirming tap follows.
    const skip = (
      <Button
        variant="ghost"
        className="text-muted-foreground"
        disabled={busy}
        data-testid={stopsTurn ? "extension-dialog-stop" : "extension-dialog-skip"}
        onClick={() => { if (stopsTurn) setConfirmStopId(id); else void send({ cancelled: true }); }}
      >
        {stopsTurn ? "Stop turn" : "Skip"}
      </Button>
    );
    // `shrink` undoes Button's base shrink-0 so the CTA yields width (and
    // wraps) instead of pushing past the edge.
    const cta = "min-w-0 flex-1 shrink whitespace-normal leading-tight";
    switch (dialog.method) {
      case "confirm":
        return (
          <div className="flex gap-2">
            <Button
              variant="secondary"
              disabled={busy}
              data-testid="extension-dialog-no"
              onClick={() => void send({ confirmed: false })}
            >
              No
            </Button>
            <Button
              variant="primary"
              className={cta}
              disabled={busy}
              data-testid="extension-dialog-yes"
              onClick={() => void send({ confirmed: true })}
            >
              Yes
            </Button>
          </div>
        );
      case "select":
        return permission ? null : <SheetFooter>{skip}</SheetFooter>;
      case "input":
      case "editor":
        return (
          <div className="flex gap-2">
            {skip}
            <Button
              variant="primary"
              className={cta}
              disabled={busy}
              data-testid="extension-dialog-send"
              onClick={() => void send({ value: dialog.method === "input" && !text.trim() ? "" : text })}
            >
              {dialog.method === "input" && !text.trim() ? "Leave blank" : "Send"}
            </Button>
          </div>
        );
      case "ask":
        if (multiAsk && page < questions.length) {
          return (
            <div className="flex gap-2">
              {skip}
              <Button
                variant="primary"
                className={cta}
                disabled={busy || askQuestionNeedsAnswer(questions[page]!, ask)}
                data-testid="extension-dialog-next"
                onClick={() => goTo(page + 1)}
              >
                {page === questions.length - 1 ? "Review" : "Next"}
              </Button>
            </div>
          );
        }
        return (
          <div className="flex gap-2">
            {skip}
            <Button
              variant="primary"
              className={cta}
              disabled={busy || !askDraftComplete(dialog, ask)}
              data-testid="extension-dialog-submit"
              onClick={() => void send(askResponse(dialog, ask))}
            >
              Submit
            </Button>
          </div>
        );
    }
  })();

  // Every question has its own buttons, by its key: one that was pressed is not there any more when the next has come.
  return (
    <div className="contents" onClickCapture={onlyIfMeant}>
      <BottomSheet
        open={open}
        onOpenChange={(next) => {
          if (!next) setHiddenId(id);
        }}
        title={dialog.method === "ask" && questions.length > 1 ? `${questions.length} questions` : dialog.planFilePath ? "Review plan" : dialog.approval ? "Permission needed" : SHEET_TITLE[dialog.method]}
        testId="extension-dialog"
        footer={footer ? <Fragment key={id}>{footer}</Fragment> : undefined}
        subHeader={
          multiAsk ? (
            <AskProgress
              steps={[
                ...questions.map((question, index) => ({ label: `Question ${index + 1}`, done: askQuestionAnswered(question, ask) })),
                { label: "Review", done: false },
              ]}
              current={page}
              onSelect={goTo}
              disabled={busy}
            />
          ) : undefined
        }
      >
        <div key={id} className="space-y-4 pb-2" data-method={dialog.method}>
          {errors[id] ? <ErrorNotice message={errors[id]} testId="extension-dialog-error" /> : null}
          {capacityBlocked ? <ErrorNotice message="64 answers are already waiting. Finish one first." testId="extension-dialog-capacity" /> : null}
          {!errors[id] && (sendingId === id || handoffs[id] || dialog.delivery) ? <p role="status" className="text-note text-tertiary">{handoffs[id] === "uncertain" || dialog.delivery === "uncertain" ? "It may not have arrived. Your answer is kept." : sendingId === id || dialog.delivery === "sending" ? "Sending…" : "Sent"}</p> : null}
          {unanswered.length > 1 || secondsLeft !== null ? (
            <p className="text-note tabular-nums text-tertiary">
              {[
                unanswered.length > 1 ? `1 of ${unanswered.length} waiting` : null,
                secondsLeft !== null ? `${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, "0")} left` : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          ) : null}

          {/* The question is the content, not a heading: text-body.
              text-title (22) shouted a sentence that is often two lines. */}
          {dialog.method !== "ask" && words ? (
            <p className="whitespace-pre-wrap text-body text-foreground break-words [overflow-wrap:anywhere]">
              <LinkedText text={words} />
            </p>
          ) : null}
          {command ? (
            // Scrolls inside itself, so a long command never pushes the choices out of view.
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-xl bg-card px-4 py-3 font-mono text-code text-foreground [overflow-wrap:anywhere]" data-testid="extension-dialog-command">{command}</pre>
          ) : null}
          {sourceId === dialog.id && sourceText ? (
            <p className="text-note text-tertiary [overflow-wrap:anywhere]" data-testid="extension-dialog-source">{sourceText}</p>
          ) : null}
          {plan ? (
            <Button
              variant="secondary"
              size="lg"
              className="w-full"
              data-testid="extension-dialog-open-plan"
              // The viewer sits beneath this sheet; the question bar brings it back.
              onClick={() => { setHiddenId(id); onOpenPath?.(plan); }}
            >
              <FileTextIcon aria-hidden />
              Read the plan
            </Button>
          ) : null}
          {dialog.method === "confirm" && dialog.message ? (
            <p className="whitespace-pre-wrap text-note text-tertiary break-words [overflow-wrap:anywhere]">
              <LinkedText text={dialog.message} />
            </p>
          ) : null}

          {dialog.method === "select" ? (() => {
            const offered = dialog.options ?? [];
            // omp lists what it would remember before the one-time answer; the narrowest goes first.
            const options = permission
              ? offered.toSorted((a, b) => Number(b.label === "Approve Once") - Number(a.label === "Approve Once"))
              : offered;
            const multi = dialog.selectionMarker === "checkbox";
            const markable = multi ? dialog.markableCount ?? options.length : options.length;
            const actions = options.slice(markable);
            return (
              <>
                {multi ? <p className="text-note text-tertiary" data-testid="extension-dialog-selection-help">Any that apply</p> : null}
                <div className={choiceList} role="group" aria-label={dialog.title || SHEET_TITLE.select}>
                  {options.slice(0, markable).map((option, index) => {
                    const checked = multi ? dialog.checkedIndices?.includes(index) ?? false : chosen?.id === id && chosen.index === index;
                    const description = option.description ?? (permission && /^always\b/i.test(option.label) ? "Every time from now on" : undefined);
                    return (
                      <div key={`${id}-${index}`}>
                        <button
                          ref={index === initialIndex ? initialOption : undefined}
                          type="button"
                          role={multi ? "checkbox" : undefined}
                          aria-checked={multi ? checked : undefined}
                          disabled={busy}
                          className={cn(rowClass, checked && "bg-foreground/20")}
                          data-testid="extension-dialog-option"
                          onClick={() => {
                            if (busy) return;
                            if (!multi) setChosen({ id, index });
                            void send({ value: option.label });
                          }}
                        >
                          {multi ? <ChoiceMark multi checked={checked} /> : null}
                          <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
                            <span className="break-words [overflow-wrap:anywhere]">{displayOptionLabel(option.label)}</span>
                            {description ? (
                              <span className="text-note text-tertiary break-words [overflow-wrap:anywhere]">{description}</span>
                            ) : null}
                          </span>
                        </button>
                        <OptionPreview preview={option.preview} />
                      </div>
                    );
                  })}
                </div>
                {actions.length ? (
                  <div className="flex flex-col gap-2" data-testid="extension-dialog-selection-actions">
                    {actions.map((option, offset) => (
                      <Button
                        ref={markable + offset === initialIndex ? initialOption : undefined}
                        key={`${id}-action-${offset}`}
                        variant={offset === actions.length - 1 ? "primary" : "secondary"}
                        size="lg"
                        className="h-auto min-h-12 w-full whitespace-normal py-2 leading-tight"
                        disabled={busy}
                        data-testid="extension-dialog-action"
                        onClick={() => void send({ value: option.label })}
                      >
                        {displayOptionLabel(option.label)}
                      </Button>
                    ))}
                  </div>
                ) : null}
              </>
            );
          })() : null}

          {dialog.method === "input" ? (
            <Input
              value={text}
              disabled={busy}
              onChange={(e) => { const value = e.currentTarget.value; if (retain()) setTexts((all) => ({ ...all, [id]: value })); }}
              onKeyDown={(e) => {
                if (e.key !== "Enter" || e.repeat || e.nativeEvent.isComposing || !text.trim()) return;
                e.preventDefault();
                void send({ value: text });
              }}
              placeholder={dialog.placeholder ?? "Your answer"}
              aria-label={dialog.title || "Your answer"}
              // An extension asking for a credential marks it secret; the
              // phone showed it in plain text while it was typed.
              type={dialog.secret ? "password" : "text"}
              autoComplete={dialog.secret ? "off" : undefined}
              enterKeyHint="send"
              data-testid="extension-dialog-input"
            />
          ) : null}

          {dialog.method === "editor" ? (
            <Textarea
              value={text}
              disabled={busy}
              onChange={(e) => { const value = e.currentTarget.value; if (retain()) setTexts((all) => ({ ...all, [id]: value })); }}
              aria-label={dialog.title || "Text"}
              rows={6}
              data-testid="extension-dialog-editor"
            />
          ) : null}

          {dialog.method === "ask" ? (
            <AskPager
              key={id}
              questions={questions}
              draft={ask}
              page={page}
              busy={busy}
              onPage={goTo}
              onToggle={(question, label) => {
                if (retain()) setAsks((all) => ({ ...all, [id]: toggleAskOption(all[id] ?? EMPTY_ASK, question, label) }));
              }}
              onCustom={(question, value) => {
                if (retain()) setAsks((all) => ({ ...all, [id]: setAskCustom(all[id] ?? EMPTY_ASK, question, value) }));
              }}
              onOther={(question) => {
                if (retain()) setAsks((all) => ({ ...all, [id]: askUseOther(all[id] ?? EMPTY_ASK, question) }));
              }}
              onEnter={() => {
                if (multiAsk) goTo(Math.min(page + 1, questions.length));
                else if (askDraftComplete(dialog, ask)) void send(askResponse(dialog, ask));
              }}
            />
          ) : null}
        </div>
      </BottomSheet>
      <ConfirmSheet
        key={`stop:${id}`}
        open={confirmStopId === id}
        onOpenChange={(next) => { if (!next) setConfirmStopId(null); }}
        title="Stop this turn?"
        description="To answer later, close the question instead."
        confirmLabel="Stop"
        cancelLabel="Keep"
        confirmTestId="extension-dialog-stop-confirm"
        busy={busy}
        onConfirm={() => {
          setConfirmStopId(null);
          void send({ cancelled: true });
        }}
      />
      {!onPendingChange && !open && hasPending ? (
        <button
          type="button"
          data-testid="extension-dialog-reopen"
          onClick={() => setHiddenId(null)}
          className="glass-pill fixed bottom-[calc(var(--composer-height,7rem)+0.75rem)] left-1/2 z-overlay min-h-12 -translate-x-1/2 rounded-full px-5 text-ui font-medium text-foreground outline-none press-bounce focus-visible:ring-2 focus-visible:ring-ring"
        >
          Question waiting
        </button>
      ) : null}
    </div>
  );
}
