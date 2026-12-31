"use client";

import { useCallback, useContext, useEffect, useReducer, useRef, useState, type ReactNode } from "react";
import { ChevronDownIcon, CircleAlertIcon, ClockIcon, PencilIcon, RotateCwIcon, SearchIcon, Trash2Icon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { showErrorToast, showToast } from "@/app/Notices";
import { useLinkIndicator } from "@/app/link-hooks";
import { EDIT_KEPT_NOTICE, UNCERTAIN_HINT, UNCERTAIN_LABEL } from "@/app/send-copy";
import { humanizeReceiptError } from "@/app/ui/OwnedBySession";
import { IconAction } from "@/app/ui/IconAction";
import { ConfirmSheet } from "@/app/ui/Sheet";
import { errorRecoveryAction } from "@/app/ui/error-recovery";
import { haptic } from "@/platform/haptic";
import { getImages, getOfflineQueueNamespace, type QueuedPrompt } from "@/runtime/offline-queue";
import { turnOutcome } from "@/runtime/receipt-outcome";
import { restoreWithdrawnDraft } from "../composer/withdrawn-draft";
import { TranscriptActionsContext } from "./TurnNotices";

// A saved command is not an offline one: it is durably owned by the outbox and
// delivery starts within moments, so it reads as ordinary sending first and
// only admits it has not gone once it has been pending long enough to be a
// real delay. The age runs from `createdAt`: the outbox re-dispatches a saved
// command every few seconds and each attempt bumps `updatedAt`, so measuring
// from the last state change kept a message sent into a dead link reading
// "Sending…" with a spinner for as long as the link stayed down.
const SLOW_SAVED_MS = 6_000;

/** How long a discard can be undone before the local copy is really removed. */
export const UNDO_MS = 5_000;

/** 32px to look at in the 44px the row has always had: the transcript below must not move. */
const pill = "my-1.5";

/** The link states in which no send can reach the computer. */
export function useSendLinkDown(): boolean {
  const { kind } = useLinkIndicator();
  return kind === "unreachable" || kind === "offline" || kind === "daemon-down";
}

/**
 * Re-renders when an unsettled send crosses SLOW_SAVED_MS, and returns the
 * test for "older than that". Time alone changes the answer, so a timer must
 * wake the caller; it is armed for the soonest crossing only.
 */
export function useSlowSend(entries: readonly QueuedPrompt[]): (entry: QueuedPrompt) => boolean {
  const [ticks, tick] = useReducer((n: number) => n + 1, 0);
  let nextDue = Infinity;
  for (const entry of entries) {
    if (entry.state !== "saved" && entry.state !== "dispatching") continue;
    const due = entry.createdAt + SLOW_SAVED_MS;
    if (due > Date.now() && due < nextDue) nextDue = due;
  }
  useEffect(() => {
    if (nextDue === Infinity) return;
    const timer = window.setTimeout(tick, Math.max(0, nextDue - Date.now()));
    return () => window.clearTimeout(timer);
  }, [nextDue, ticks]);
  return (entry) => Date.now() - entry.createdAt >= SLOW_SAVED_MS;
}

export type SendPhase = "waiting" | "sending" | "retrying" | "stalled";

/**
 * What an unsettled send is waiting for, or null when it is in no such state.
 * With the link down nothing is being attempted that can succeed, so it says
 * so; an old message never goes back to reading "Sending…".
 */
export function sendPhase(entry: QueuedPrompt, old: boolean, linkDown: boolean): SendPhase | null {
  if (entry.state !== "saved" && entry.state !== "dispatching") return null;
  if (linkDown) return "waiting";
  if (entry.state === "dispatching") return old ? "retrying" : "sending";
  return old ? "stalled" : "sending";
}

/**
 * The one route that removes a send: its outbox entry first, then its
 * optimistic `local:<commandId>` echo in the same step, by exact command ID.
 * Every Discard/Remove/Edit goes through here so none can leave the echo
 * behind. Resolves false, touching nothing, when the entry could not be
 * removed (`cancel` resolves false once the intent has moved on): callers
 * must tell the user rather than let the row quietly return.
 */
export async function removeSend(
  commandId: string,
  cancel: () => Promise<boolean>,
  dropEcho: ((commandId: string) => void) | undefined,
): Promise<boolean> {
  if (!await cancel()) return false;
  dropEcho?.(commandId);
  return true;
}

export interface UndoableDiscard {
  hidden: ReadonlySet<string>;
  discard: (id: string, cancel: () => Promise<unknown>) => void;
}

/**
 * Discards that can be taken back. The item is hidden at once and only really
 * cancelled when the grace period ends, so Undo restores it with its photos
 * and receipt intact; re-queueing or restoring to the composer could not keep
 * both. A discard already made must not be lost when the owner unmounts, nor
 * when the page is hidden: a WebView suspended or killed inside the window
 * never runs the timer, and the row came back on the next launch.
 *
 * The owner decides what "hidden" covers: the Outbox hides a
 * row, the transcript hides the whole user turn that owns the failed send's
 * echo (a pill-only hide left the bubble reading as a normally sent message
 * for the whole undo window).
 */
export function useUndoableDiscard(): UndoableDiscard {
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  const timers = useRef(new Map<string, { timer: number; fire: () => void }>());
  const commit = useCallback(() => {
    for (const { timer, fire } of [...timers.current.values()]) { window.clearTimeout(timer); fire(); }
  }, []);
  // The owner going away always commits what is waiting. The page-level listeners exist only while
  // something is: every user row in the transcript owns one of these, and almost none ever discards.
  useEffect(() => commit, [commit]);
  const waiting = hidden.size > 0;
  useEffect(() => {
    if (!waiting) return;
    const onVisibility = () => { if (document.visibilityState === "hidden") commit(); };
    window.addEventListener("pagehide", commit);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", commit);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [waiting, commit]);
  const discard = useCallback((id: string, cancel: () => Promise<unknown>) => {
    const unhide = () => setHidden((ids) => { const next = new Set(ids); next.delete(id); return next; });
    const fire = () => {
      timers.current.delete(id);
      cancel()
        .catch((error) => { haptic("error"); showErrorToast(error); })
        .finally(unhide);
    };
    setHidden((ids) => new Set([...ids, id]));
    timers.current.set(id, { timer: window.setTimeout(fire, UNDO_MS), fire });
    showToast("Message discarded", "info", {
      label: "Undo",
      onClick: () => {
        const held = timers.current.get(id);
        if (!held) return;
        window.clearTimeout(held.timer);
        timers.current.delete(id);
        unhide();
      },
    }, { kind: "undo", durationMs: UNDO_MS });
  }, []);
  return { hidden, discard };
}

/**
 * Put a failed send's text and photos back in the composer, then drop the row.
 * A failed command's ID is spent, so the saved-message edit path (which
 * reserves and transfers a `saved` command) refuses it; this builds the same
 * restore from the row's own retained bytes. The draft is saved first and the
 * row removed only after, so a failed save loses nothing. Photos that were not
 * retained refuse the edit rather than silently coming back without them.
 * When the row cannot then be removed (the send moved on) the draft stays
 * restored, by design, and the user is told the original was kept too.
 */
export async function editFailedSend(
  entry: QueuedPrompt,
  cancel: () => Promise<boolean>,
  dropEcho: ((commandId: string) => void) | undefined,
): Promise<void> {
  const namespace = getOfflineQueueNamespace();
  const images = entry.imageCount > 0 ? await getImages(entry.commandId, namespace) : [];
  if (entry.droppedImages || images.length !== entry.imageCount)
    throw new Error("The original photos are unavailable. The message has been kept.");
  const recoveryId = JSON.stringify(["outbox-edit", entry.commandId, entry.createdAt, "failed"]);
  const notice = await restoreWithdrawnDraft(
    entry.sessionPath, { messages: [{ text: entry.text, images }], imagesDropped: false, truncated: false }, namespace, recoveryId, { replaces: entry.recoveryIds },
  );
  if (!await removeSend(entry.commandId, cancel, dropEcho)) { showToast(EDIT_KEPT_NOTICE); return; }
  if (notice) showToast(notice);
}

/** A receipt stays legible with the controls folded. A local preview and
 * a saved bubble expose the same disclosure, without nesting buttons in it. */
export function DeliveryReceipt({ preview, receipt, children }: {
  preview?: ReactNode;
  receipt: ReactNode;
  children?: ReactNode;
}) {
  if (!children) return <div className="flex justify-end">{receipt}</div>;
  return (
    <details className="group/send">
      <summary className="cursor-pointer list-none rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        {preview}
        <span className={`flex min-h-11 items-center justify-end gap-1 ${preview ? "pr-11" : ""}`}>
          {receipt}
          <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-tertiary group-open/send:rotate-180" />
        </span>
      </summary>
      {children}
    </details>
  );
}

/**
 * Delivery under a user bubble: saved, sending, or unconfirmed. An uncertain
 * handoff may already have reached the agent, so checking it must never look
 * like a fresh send and removing the local copy must not imply cancellation.
 */
export function QueuedMessage({
  entry,
  onCancel,
  onDiscard,
  onRetry,
  onEdit,
  reason,
}: {
  entry: QueuedPrompt;
  /** Removes a saved or unconfirmed send (the latter after its confirmation). */
  onCancel: () => unknown;
  /** Starts the undoable discard of a failed send; the owner hides what it owns. */
  onDiscard: () => void;
  onRetry: () => void;
  /** Puts a failed message back in the composer. */
  onEdit: () => unknown;
  reason?: string;
}) {
  const transcriptActions = useContext(TranscriptActionsContext);
  const [discard, setDiscard] = useState<{ cancel: () => void } | null>(null);
  useEffect(() => setDiscard(null), [entry.commandId, entry.state, entry.updatedAt]);
  const isOld = useSlowSend([entry]);
  const linkDown = useSendLinkDown();
  const old = isOld(entry);
  // The daemon holds an accepted prompt until an agent frees up, then sends it
  // itself: the user still waits, but there is nothing to retry or cancel.
  const busy = entry.state === "accepted" && entry.receipt?.code === "agents_busy";
  // The agent received a failed prompt and only the turn ended early: the
  // transcript is the receipt, and "Not sent" would read as a lost message.
  if (entry.state === "failed" && turnOutcome(entry)) return null;
  if (!busy && entry.state !== "saved" && entry.state !== "dispatching" && entry.state !== "uncertain" && entry.state !== "failed") return null;
  const phase = sendPhase(entry, old, linkDown);
  const sending = phase === "sending" || phase === "retrying";
  const waiting = phase === "waiting";
  // Only a send older than the grace period admits it has not gone.
  const slow = entry.state === "saved" && old;
  // A failed command is terminal: reusing its ID cannot start another
  // attempt, so only saved and uncertain delivery offer Try again.
  const retryable = entry.state === "uncertain" || slow;
  // `entry.error` is the daemon's own refusal text, humanized like every
  // other receipt surface; a caller-supplied `reason` is already human copy.
  const why =
    entry.state === "failed"
      ? (reason ?? (entry.error ? humanizeReceiptError(entry.error) : ""))
      : busy && entry.error
        ? humanizeReceiptError(entry.error)
        : "";
  const recovery = entry.state === "failed"
    ? errorRecoveryAction({ message: entry.error ?? entry.receipt?.error, code: entry.receipt?.code }, transcriptActions?.switchModel)
    : undefined;
  // Receipts stay short; the hint says what to do about them. Failed rows
  // offer no Try again (the command ID is spent): Edit puts the message back in
  // the composer, Discard can be undone. The label already says the message was
  // not sent, so a failed row's paragraph is the computer's own reason and
  // appears only when there is one. While the link is down the label already
  // says what is happening, so no hint competes.
  const hint = entry.state === "uncertain" ? UNCERTAIN_HINT
    : entry.state === "failed" ? (why || undefined)
      : undefined;
  const tone = entry.state === "uncertain" ? "text-warning"
    : entry.state === "failed" || phase === "stalled" ? "text-danger" : "text-muted-foreground";
  const receipt = (
    <span className={`flex items-center gap-1.5 font-medium ${tone}`}>
      {sending || busy ? (
        <Spinner size={14} label={null} />
      ) : waiting ? (
        <ClockIcon aria-hidden className="size-3.5 shrink-0" />
      ) : (
        <CircleAlertIcon aria-hidden className="size-3.5 shrink-0" />
      )}
      <span>
        {busy ? "Waiting for an agent"
          : waiting ? "Waiting"
            : phase === "retrying" ? "Trying again…"
              : sending ? "Sending…"
                : entry.state === "uncertain" ? UNCERTAIN_LABEL
                  : "Not sent"}
      </span>
    </span>
  );
  return (
    <div
      className="min-w-0 text-meta"
      role="status"
      aria-live="polite"
      aria-description={hint ?? (why || undefined)}
      title={why || undefined}
      data-testid="send-status"
      data-state={entry.state}
      data-slow={slow ? "true" : undefined}
    >
      <DeliveryReceipt key={entry.commandId + entry.state} receipt={receipt}>
        {entry.state !== "dispatching" && !busy ? (
          <div className="flex min-h-11 min-w-0 flex-wrap items-center justify-end gap-x-3 gap-y-1 px-1.5">
            {hint ? <p className="basis-full break-words text-right text-muted-foreground">{hint}</p> : null}
            {entry.state === "failed" ? (
              <IconAction Icon={PencilIcon} label="Edit" onClick={() => void onEdit()} />
            ) : null}
            {retryable ? (
              // An uncertain send asks the computer whether it arrived and resends
              // nothing; only a saved one sends again. The label says which.
              <Button type="button" size="sm" className={pill} aria-label={entry.state === "uncertain" ? "Check" : "Try again"} onClick={onRetry}>
                {entry.state === "uncertain" ? <SearchIcon aria-hidden strokeWidth={1.75} /> : <RotateCwIcon aria-hidden strokeWidth={1.75} />}
                {entry.state === "uncertain" ? "Check" : "Try again"}
              </Button>
            ) : null}
            {recovery ? (
              <Button type="button" size="sm" className={pill} aria-label={recovery.label} onClick={recovery.onClick}>
                {recovery.icon ? <recovery.icon aria-hidden strokeWidth={1.75} /> : null}
                {recovery.label}
              </Button>
            ) : null}
            {entry.state === "failed" ? (
              <IconAction Icon={Trash2Icon} label="Discard" onClick={onDiscard} />
            ) : (
              <IconAction Icon={Trash2Icon} label="Remove" onClick={() => entry.state === "uncertain" ? setDiscard({ cancel: onCancel }) : onCancel()} />
            )}
          </div>
        ) : null}
      </DeliveryReceipt>
      <ConfirmSheet
        open={discard !== null}
        onOpenChange={(open) => { if (!open) setDiscard(null); }}
        title="Remove this message?"
        description="Your computer may already have it. This only removes the copy here."
        confirmLabel="Remove"
        onConfirm={() => { const held = discard; setDiscard(null); held?.cancel(); }}
      />
    </div>
  );
}
