"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { JSX } from "react";
import { AskFormView } from "./AskFormView";
import { ChoiceMark, fieldClass, rowClass } from "./dialog-controls";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { haptic } from "@/platform/haptic";

import type { OmpSessionController } from "../../runtime/omp-session-controller";
import { startVisibleInterval } from "../../runtime/visible-interval";
import {
  askDraftComplete,
  askResponse,
  expireExtensionDialogs,
  setAskCustom,
  toggleAskOption,
  type AskDraft,
  type ExtensionDialog,
  type ExtensionDialogResponse,
} from "../../runtime/extension-dialogs";
import { formData, initialFormDraft, parseAskForm, type FormDraft } from "../../runtime/ask-form";
import { useStoreValue } from "../store-hooks";
import { askToolRunning } from "../../domain/ask-running";
import { displayOptionLabel } from "../../runtime/extension-dialogs";
import { BottomSheet } from "../ui/Sheet";
import { ErrorNotice } from "../ui/ErrorNotice";
import { LinkedText } from "../ui/LinkedText";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { ALERT_CANCEL, ALERT_DESTRUCTIVE, ConfirmDialog } from "../ui/GroupedList";

// Closing hides a question without answering it. Declining one is not always
// harmless: since omp 18.18.3 its `ask` tool walks an HTML form field by field
// through generic select/input dialogs, and cancelling ANY field aborts the
// whole turn and throws away every earlier answer. So whenever an `ask` is
// running (or the dialog is the structured `ask` method) the dismiss control is
// the quiet, twice-confirmed "Stop turn"; only unrelated extension prompts,
// whose cancellation they define themselves, say "Skip question". Collab's
// dialog uses the same two words.

const EMPTY_ASK: AskDraft = { selected: {}, custom: {} };

const SHEET_TITLE: Record<ExtensionDialog["method"], string> = {
  select: "Choose an option",
  confirm: "Confirm",
  input: "Answer needed",
  editor: "Edit text",
  ask: "Question",
  form: "Questions",
};

/** A separate disclosure, never nested in a choice or submission control. */
function OptionPreview({ preview }: { preview?: string }): JSX.Element | null {
  return preview ? (
    <details className="pb-2 pl-10" data-testid="extension-option-preview">
      <summary className="min-h-12 cursor-pointer py-3 text-meta font-medium text-primary-text">Inspect preview</summary>
      <pre className="max-h-[50dvh] overflow-auto whitespace-pre-wrap rounded-lg bg-surface-2 p-3 text-meta break-words [overflow-wrap:anywhere]">{preview}</pre>
    </details>
  ) : null;
}

export interface ExtensionDialogSheetProps {
  controller: OmpSessionController;
  onPendingChange?: (hasPending: boolean) => void;
}

export function ExtensionDialogSheet({ controller, onPendingChange }: ExtensionDialogSheetProps): JSX.Element | null {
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
  const [forms, setForms] = useState<Record<string, FormDraft>>({});
  const [hiddenId, setHiddenId] = useState<string | null>(null);
  const [sendingId, setSendingId] = useState<string | null>(null);
  const inFlight = useRef(new Set<string>());
  const retained = useRef(new Map<string, symbol>());
  const [chosen, setChosen] = useState<{ id: string; index: number } | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  // Which question's Stop turn confirmation is open; one tap ended the whole turn.
  const [confirmStopId, setConfirmStopId] = useState<string | null>(null);
  // omp aborts the whole turn when any field of an `ask` form is cancelled, so
  // every dialog raised while one runs must say "Stop turn".
  const askRunning = useStoreValue(store, (s) => askToolRunning(s.messages, s.streamingMessage));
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
  // Mid-form, omp sends the next field moments after an answer: stay on the
  // field just answered rather than dropping the sheet and reopening it. Once
  // the ask ends there is nothing left to show.
  const justAnswered = askRunning ? pending.findLast(answered) : undefined;
  const dialog = unanswered[0] ?? troubled ?? justAnswered ?? null;
  const hasPending = unanswered.length > 0 || troubled !== undefined;

  useEffect(() => {
    setTexts({}); setAsks({}); setForms({}); setHandoffs({}); setErrors({});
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
    setTexts(discard); setAsks(discard); setForms(discard); setHandoffs(discard); setErrors(discard);
    setSendingId((key) => key && retired.has(key) ? null : key);
    setChosen((value) => value && retired.has(value.id) ? null : value);
    setHiddenId((key) => key && retired.has(key) ? null : key);
  }, [closed, sessionPath, controller]);

  useEffect(() => {
    onPendingChange?.(hasPending);
  }, [hasPending, onPendingChange]);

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
    window.addEventListener("collab:show", show);
    window.addEventListener("extension-dialog:show", show);
    return () => {
      window.removeEventListener("collab:show", show);
      window.removeEventListener("extension-dialog:show", show);
    };
  }, []);

  // The agent's markup is only read into an inert model (never inserted).
  const formHtml = dialog?.method === "form" ? dialog.html ?? "" : null;
  const form = useMemo(() => (formHtml === null ? null : parseAskForm(formHtml)), [formHtml]);
  if (!dialog) return null;
  // Cancelling a form raised by omp's `ask` tool aborts the turn; so does
  // cancelling any dialog while an ask runs.
  const stopsTurn = dialog.method === "ask" || (dialog.method === "form" && dialog.askCall === true) || askRunning;
  const id = questionKey(dialog.id);
  const capacityBlocked = !retained.current.has(id) && retained.current.size >= 64;
  const busy = capacityBlocked || sendingId === id || inFlight.current.has(id) || handoffs[id] !== undefined || dialog.delivery !== undefined;
  const open = hiddenId !== id;
  const text = texts[id] ?? (dialog.method === "editor" ? dialog.prefill ?? "" : "");
  const ask = asks[id] ?? EMPTY_ASK;
  const formDraft = form ? forms[id] ?? initialFormDraft(form) : null;
  const secondsLeft = expiresAt === null ? null : Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const questions = dialog.questions ?? [];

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
      const uncertain = typeof status !== "number" || status >= 500;
      if (uncertain || status === 409) setHandoffs((all) => ({ ...all, [id]: status === 409 ? "stale" : "uncertain" }));
      setErrors((all) => ({ ...all, [id]: `${uncertain ? "Delivery is unknown. Your answer is kept. " : ""}${humanizeDaemonError(e)}` }));
    } finally {
      if (owner.current === controller && retained.current.get(id) === ticket) {
        inFlight.current.delete(id);
        setSendingId((current) => (current === id ? null : current));
      }
    }
  };

  // Footers: tonal secondary sized to its label + one filled CTA taking the
  // rest, so the pair never overflows the edge at 150% text.
  const footer = (() => {
    const skip = stopsTurn ? (
      // Quiet on purpose: it ends the agent's turn, so it must never sit beside
      // Submit at the same weight. A second, confirming tap follows.
      <button
        type="button"
        disabled={busy}
        data-testid="extension-dialog-stop"
        onClick={() => setConfirmStopId(id)}
        className="pressable h-11 shrink-0 rounded-lg px-3 text-ui font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
      >
        Stop turn
      </button>
    ) : (
      <button
        type="button"
        disabled={busy}
        data-testid="extension-dialog-skip"
        onClick={() => void send({ cancelled: true })}
        className="pressable h-11 shrink-0 rounded-lg bg-surface-3 px-5 text-ui font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
      >
        Skip question
      </button>
    );
    // `shrink` undoes Button's base shrink-0 so the CTA yields width (and
    // wraps) instead of pushing past the edge.
    const cta = "pressable h-auto min-h-11 min-w-0 flex-1 shrink whitespace-normal rounded-lg px-4 py-2 text-ui font-semibold leading-tight";
    switch (dialog.method) {
      case "confirm":
        return (
          <div className="flex gap-2">
            <Button
              variant="secondary"
              className="pressable h-11 shrink-0 rounded-lg bg-surface-3 px-5 text-ui font-medium"
              disabled={busy}
              data-testid="extension-dialog-no"
              onClick={() => void send({ confirmed: false })}
            >
              No
            </Button>
            <Button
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
        return <div className="flex justify-end">{skip}</div>;
      case "input":
      case "editor":
        return (
          <div className="flex gap-2">
            {skip}
            <Button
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
        return (
          <div className="flex gap-2">
            {skip}
            <Button
              className={cta}
              disabled={busy || !askDraftComplete(dialog, ask)}
              data-testid="extension-dialog-submit"
              onClick={() => void send(askResponse(dialog, ask))}
            >
              Submit
            </Button>
          </div>
        );
      case "form":
        return (
          <div className="flex gap-2">
            {skip}
            <Button
              className={cta}
              disabled={busy || !form || !formDraft}
              data-testid="extension-dialog-submit"
              onClick={() => { if (form && formDraft) void send({ data: formData(form, formDraft) }); }}
            >
              Submit
            </Button>
          </div>
        );
    }
  })();

  return (
    <>
      <BottomSheet
        open={open}
        onOpenChange={(next) => {
          if (!next) setHiddenId(id);
        }}
        title={dialog.method === "ask" && questions.length > 1 ? `${questions.length} questions` : SHEET_TITLE[dialog.method]}
        testId="extension-dialog"
        footer={footer}
      >
        <div className="space-y-4 pb-2" data-method={dialog.method}>
          {errors[id] ? <ErrorNotice message={errors[id]} testId="extension-dialog-error" /> : null}
          {capacityBlocked ? <ErrorNotice message="64 questions already have retained answers. Finish one before answering another; none of your drafts were removed." testId="extension-dialog-capacity" /> : null}
          {!errors[id] && (sendingId === id || handoffs[id] || dialog.delivery) ? <p role="status" className="text-meta text-muted-foreground">{handoffs[id] === "uncertain" || dialog.delivery === "uncertain" ? "Delivery is unknown. Your answer is kept." : sendingId === id || dialog.delivery === "sending" ? "Sending answer…" : "Answer sent."}</p> : null}
          {stopsTurn ? <p className="text-meta text-muted-foreground">Stop turn ends this turn. Close to answer later.</p> : null}
          {unanswered.length > 1 || secondsLeft !== null ? (
            <p className="text-caption font-medium tabular-nums text-muted-foreground">
              {[
                unanswered.length > 1 ? `1 of ${unanswered.length} waiting` : null,
                secondsLeft !== null ? `${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, "0")} left to answer` : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          ) : null}

          {/* The question is the content, not a heading: text-body medium.
              text-title (22) shouted a sentence that is often two lines. */}
          {dialog.method !== "ask" && dialog.title ? (
            <p className="whitespace-pre-wrap text-body font-medium text-foreground break-words [overflow-wrap:anywhere]">
              <LinkedText text={dialog.title} />
            </p>
          ) : null}
          {dialog.method === "confirm" && dialog.message ? (
            <p className="whitespace-pre-wrap text-meta text-muted-foreground break-words [overflow-wrap:anywhere]">
              <LinkedText text={dialog.message} />
            </p>
          ) : null}

          {dialog.method === "select" ? (() => {
            const options = dialog.options ?? [];
            const multi = dialog.selectionMarker === "checkbox";
            const markable = multi ? dialog.markableCount ?? options.length : options.length;
            const actions = options.slice(markable);
            return (
              <>
                {multi ? <p className="text-meta text-muted-foreground" data-testid="extension-dialog-selection-help">Tick each choice that applies, then tap Done selecting.</p> : null}
                <div className="flex flex-col gap-2" role="group" aria-label={dialog.title || SHEET_TITLE.select}>
                  {options.slice(0, markable).map((option, index) => {
                    const checked = multi ? dialog.checkedIndices?.includes(index) ?? false : chosen?.id === id && chosen.index === index;
                    return (
                      <div key={`${id}-${index}`}>
                        <button
                          type="button"
                          role={multi ? "checkbox" : undefined}
                          aria-checked={multi ? checked : undefined}
                          disabled={busy}
                          className={rowClass}
                          data-testid="extension-dialog-option"
                          onClick={() => {
                            if (busy) return;
                            if (!multi) setChosen({ id, index });
                            void send({ value: option.label });
                          }}
                        >
                          <ChoiceMark multi={multi} checked={checked} />
                          <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
                            <span className="break-words [overflow-wrap:anywhere]">{displayOptionLabel(option.label)}</span>
                            {option.description ? (
                              <span className="text-meta text-muted-foreground break-words [overflow-wrap:anywhere]">{option.description}</span>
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
                        key={`${id}-action-${offset}`}
                        variant={offset === actions.length - 1 ? "primary" : "secondary"}
                        className="pressable h-auto min-h-12 w-full whitespace-normal rounded-lg px-4 py-2 text-ui font-semibold leading-tight"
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
              placeholder={dialog.placeholder ?? "Type your answer"}
              aria-label={dialog.title || "Your answer"}
              // An extension asking for a credential marks it secret; the
              // phone showed it in plain text while it was typed.
              type={dialog.secret ? "password" : "text"}
              autoComplete={dialog.secret ? "off" : undefined}
              className={`h-12 ${fieldClass}`}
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
              className={`min-h-40 resize-none py-3 ${fieldClass}`}
              data-testid="extension-dialog-editor"
            />
          ) : null}

          {dialog.method === "form" ? (
            form && formDraft ? (
              <AskFormView
                form={form}
                draft={formDraft}
                disabled={busy}
                onChange={(next) => { if (retain()) setForms((all) => ({ ...all, [id]: next })); }}
              />
            ) : (
              <p className="text-meta text-muted-foreground" data-testid="extension-dialog-form-unavailable">
                This question cannot be shown on this device. Answer it on your computer, or stop the turn.
              </p>
            )
          ) : null}

          {dialog.method === "ask"
            ? questions.map((question) => {
                const picked = ask.selected[question.id] ?? [];
                return (
                  <section key={question.id} className="space-y-2" data-testid="extension-dialog-question">
                    {question.header ? (
                      <p className="text-caption font-medium text-muted-foreground">{question.header}</p>
                    ) : null}
                    <p className="whitespace-pre-wrap text-body font-medium text-foreground break-words [overflow-wrap:anywhere]">
                      <LinkedText text={question.question} />
                    </p>
                    {question.multi ? (
                      <p className="text-meta text-muted-foreground">Pick any, or submit none</p>
                    ) : null}
                    <div
                      className="flex flex-col gap-2"
                      role={question.multi ? "group" : "radiogroup"}
                      aria-label={question.question}
                    >
                      {question.options.map((option, index) => {
                        const checked = picked.includes(option.label);
                        return (
                          <div key={`${question.id}-${index}`}>
                          <button
                            type="button"
                            role={question.multi ? "checkbox" : "radio"}
                            aria-checked={checked}
                            disabled={busy}
                            className={rowClass}
                            data-testid="extension-dialog-ask-option"
                            onClick={() => { if (retain()) setAsks((all) => ({ ...all, [id]: toggleAskOption(all[id] ?? EMPTY_ASK, question, option.label) })); }}
                          >
                            <ChoiceMark multi={Boolean(question.multi)} checked={checked} />
                            <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5">
                              <span className="break-words [overflow-wrap:anywhere]">{option.label}</span>
                              {index === question.recommended ? (
                                <span className="text-caption font-medium text-primary-text">Recommended</span>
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
                    </div>
                    <Input
                      value={ask.custom[question.id] ?? ""}
                      disabled={busy}
                      onChange={(e) => {
                        const value = e.currentTarget.value;
                        if (retain()) setAsks((all) => ({ ...all, [id]: setAskCustom(all[id] ?? EMPTY_ASK, question, value) }));
                      }}
                      placeholder={question.options.length ? "Or write your own answer" : "Your answer"}
                      aria-label={`Your own answer: ${question.question}`}
                      className={`h-12 ${fieldClass}`}
                      data-testid="extension-dialog-ask-custom"
                    />
                  </section>
                );
              })
            : null}
        </div>
      </BottomSheet>
      <ConfirmDialog
        open={confirmStopId === id}
        onOpenChange={(next) => { if (!next) setConfirmStopId(null); }}
        title="Stop the agent's turn?"
        description="Declining this question ends the turn the agent is working on. To answer later, close this sheet instead."
        actions={
          <>
            <button
              type="button"
              className={ALERT_DESTRUCTIVE}
              disabled={busy}
              data-testid="extension-dialog-stop-confirm"
              onClick={() => {
                setConfirmStopId(null);
                haptic("medium");
                void send({ cancelled: true });
              }}
            >
              Stop turn
            </button>
            <button type="button" className={ALERT_CANCEL} onClick={() => setConfirmStopId(null)}>
              Keep question
            </button>
          </>
        }
      />
      {!open && hasPending ? (
        <button
          type="button"
          data-testid="extension-dialog-reopen"
          onClick={() => setHiddenId(null)}
          className="fixed bottom-20 left-1/2 z-40 min-h-12 -translate-x-1/2 rounded-full bg-surface-3 px-5 text-ui font-medium tabular-nums text-foreground shadow-[var(--shadow-float)] press-bounce"
        >
          Question waiting, tap to answer
        </button>
      ) : null}
    </>
  );
}
