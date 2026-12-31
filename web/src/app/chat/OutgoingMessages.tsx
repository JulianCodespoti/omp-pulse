"use client";

import { ArrowUpIcon, CheckIcon, ChevronDownIcon, ChevronUpIcon, CircleAlertIcon, ClockIcon, CornerDownRightIcon, PencilIcon, RotateCwIcon, SearchIcon, Trash2Icon } from "lucide-react";
import { useCallback, useLayoutEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useStoreValue } from "@/app/store-hooks";
import { showErrorToast, showToast } from "@/app/Notices";
import { SEND_KEPT_NOTICE, UNCERTAIN_HINT, UNCERTAIN_LABEL, UNCERTAIN_SEND_TOAST } from "@/app/send-copy";
import { IconAction } from "@/app/ui/IconAction";
import { BottomSheet, ConfirmSheet } from "@/app/ui/Sheet";
import { humanizeReceiptError } from "@/app/ui/OwnedBySession";
import { errorRecoveryAction } from "@/app/ui/error-recovery";
import { typedText } from "@/domain/messages";
import { haptic } from "@/platform/haptic";
import { pendingIntentActions } from "@/runtime/browser-pending-actions";
import { isPendingIntent, type PendingSend } from "@/runtime/browser-pending-presentation";
import type { QueuedPrompt } from "@/runtime/offline-queue";
import type { OmpSessionController } from "@/runtime/omp-session-controller";
import { selectCanPromoteQueuedMessage } from "@/runtime/omp-store";
import { turnOutcome } from "@/runtime/receipt-outcome";
import { DeliveryNotice, useDeliveryNotices } from "./DeliveryNotice";
import { PendingQueueActions } from "./pending-queue-actions";
import { restoreWithdrawnDraft } from "../composer/withdrawn-draft";
import { DeliveryReceipt, editFailedSend, removeSend, sendPhase, useSendLinkDown, useSlowSend, useUndoableDiscard, type SendPhase } from "../parts/QueuedMessage";
import { getDraftNamespace } from "../composer/use-draft";

export type OutboxAccess = { count: number; show: () => void };

type QueueRow =
  | { kind: "steering" | "followUp"; text: string; key: string; notice: string; taken: boolean; itemId?: string }
  | { kind: "outbox"; text: string; key: string; notice: string; entry: PendingSend }
  | { kind: "summary"; group: "delivered" | "earlier"; ids: string[] };

const KIND_LABEL = { steering: "Steering", followUp: "Queued" } as const;

const heldForAgent = (entry: QueuedPrompt) => entry.receipt?.code === "agents_busy";

/** omp died before reporting the outcome. The outbox can be the only copy of a prompt it held. */
const isInterrupted = (entry: QueuedPrompt) => turnOutcome(entry) === "interrupted";

/** The computer has this message (omp took it; a turn may be running it) and
 * only the transcript row has yet to confirm it. Not "Sending…": nothing is in
 * flight. A send held for a free agent is a real wait and keeps its own row. */
const isDelivered = (entry: QueuedPrompt) =>
  (entry.state === "accepted" && !heldForAgent(entry)) || entry.state === "received" || entry.state === "running" || entry.state === "forwarded" && !isInterrupted(entry);

/**
 * The tail of the conversation holds only sends without a row of their own.
 * Outbox reads the same live entries, including any the reader has dismissed.
 * No copy goes into transcript history and neither view owns delivery.
 *
 * Discarding a durable send may lose images and is the device's sole record
 * of the message, so it is undoable for a few seconds (saved/refused) or asks
 * first (unconfirmed: it may already have arrived). A queued omp message is
 * one tap, as in the terminal; Edit keeps its original text and photos.
 */
export function OutgoingMessages({ controller, pending, onChooseModel, onOutboxChange }: {
  onOutboxChange?: (value: OutboxAccess | null) => void;
  controller: OmpSessionController;
  /** Retained sends for this credential/session with no transcript bubble. */
  pending: readonly PendingSend[];
  onChooseModel?: () => void;
}) {
  const store = controller.getStore();
  const queued = useStoreValue(store, (s) => s.queuedMessages);
  const sessionPath = useStoreValue(store, state => state.sessionPath);
  const canPromote = useStoreValue(store, state => state.sessionPath !== null
    && selectCanPromoteQueuedMessage(state, state.sessionPath));
  const [inflight] = useState(() => new PendingQueueActions());
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [discard, setDiscard] = useState<QueuedPrompt | null>(null);
  const [showDelivered, setShowDelivered] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const show = useCallback(() => setReviewing(true), []);
  const [showEarlier, setShowEarlier] = useState(false);
  const undo = useUndoableDiscard();
  const isOld = useSlowSend(pending);
  const linkDown = useSendLinkDown();
  useLayoutEffect(() => {
    inflight.reset();
    setBusyKeys(new Set());
    setDiscard(null);
    setReviewing(false);
    setShowEarlier(false);
    setShowDelivered(false);
    return () => inflight.reset();
  }, [inflight, sessionPath, controller]);

  // The file or a queue chip can beat confirmation of our own send. Keep
  // this device's status without printing the same prompt twice.
  const checking = pending.some(entry => isPendingIntent(entry) && entry.text);
  const messages = useStoreValue(store, state => checking ? state.messages : null);
  const inChat = new Set(messages?.flatMap(message => message.sourceEntryId ? typedText(message)?.trim() ?? [] : []));
  if (checking) for (const text of [...queued.steering, ...queued.followUp]) inChat.add(text.trim());
  const counts = new Map<string, number>();
  // A change from queued to failed needs attention again. Routine retries
  // and receipt refreshes for the same command must not unhide its notice.
  const outbox = pending.filter(entry => !undo.hidden.has(entry.commandId)).map(entry => {
    const state = turnOutcome(entry) ?? (entry.state === "failed" || entry.state === "uncertain" ? entry.state : "pending");
    const key = `outbox\u0000${entry.commandId}`;
    return { kind: "outbox" as const, text: entry.text, key, entry, notice: `${key}\u0000${entry.createdAt}\u0000${state}` };
  });
  // The owner marks messages it has taken out of the queue with a taken- ID.
  const owner = [
    ...queued.steering.map((text, index) => {
      const itemId = queued.steeringIds?.[index];
      return { kind: "steering" as const, text, taken: queued.liveSteered === null || index < queued.liveSteered || itemId?.startsWith("taken-") === true, itemId };
    }),
    ...queued.followUp.map((text, index) => {
      const itemId = queued.followUpIds?.[index];
      return { kind: "followUp" as const, text, taken: itemId?.startsWith("taken-") === true, itemId };
    }),
  ].map((row) => {
    // Exact owner IDs survive duplicate neighbours leaving the queue.
    const id = `${row.kind}\u0000${row.taken ? "taken" : "held"}\u0000${row.itemId ?? row.text}`;
    const n = counts.get(id) ?? 0;
    counts.set(id, n + 1);
    const key = `${id}\u0000${n}`;
    return { ...row, key, notice: row.itemId ? key : `temporary:${key}` };
  });
  const all = [...outbox, ...owner];
  const { isHidden, dismiss } = useDeliveryNotices(sessionPath, all.map(row => row.notice));
  useLayoutEffect(() => {
    if (!all.length) setReviewing(false);
    onOutboxChange?.(all.length ? { count: all.length, show } : null);
  }, [all.length, onOutboxChange, show]);
  const visible = outbox.filter(row => !isHidden(row.notice));
  // The transcript can lag behind several deliveries. A summary takes one
  // line and dismisses only the notices it currently represents.
  const deliveredIds = visible.filter(row => isDelivered(row.entry)).map(row => row.notice);
  const earlierIds = visible.filter(row => row.entry.beforeWindow).map(row => row.notice);
  const rows: QueueRow[] = [
    ...(deliveredIds.length > 1 ? [{ kind: "summary" as const, group: "delivered" as const, ids: deliveredIds }] : []),
    ...(earlierIds.length ? [{ kind: "summary" as const, group: "earlier" as const, ids: earlierIds }] : []),
    ...visible.filter(({ entry }) => entry.beforeWindow ? showEarlier : deliveredIds.length <= 1 || showDelivered || !isDelivered(entry)),
    ...owner.filter(row => !isHidden(row.notice)),
  ];

  async function act(key: string, run: () => Promise<void>): Promise<void> {
    if (!sessionPath || store.getState().sessionPath !== sessionPath) return;
    const token = inflight.begin(key);
    if (token === null) return;
    setBusyKeys(keys => new Set([...keys, key]));
    const isCurrent = () => inflight.isCurrent(key, token) && store.getState().sessionPath === sessionPath;
    try {
      await run();
    } catch (error) {
      if (isCurrent()) {
        haptic("error");
        showErrorToast(error);
      }
    } finally {
      if (inflight.finish(key, token)) {
        setBusyKeys(keys => {
          const next = new Set(keys);
          next.delete(key);
          return next;
        });
      }
    }
  }

  // omp declined: the message was delivered before the tap landed.
  const delivered = () => showToast("This message is no longer held in the queue.", "info");

  const queueActions = (row: Extract<QueueRow, { kind: "steering" | "followUp" }>) => row.taken || !row.itemId ? {
    edit: undefined, sendNow: undefined, remove: undefined, removeLabel: "Remove queued message",
  } : ({
    edit: () => act(row.key, async () => {
      const result = await controller.removeQueuedMessage(row.kind, row.text, row.itemId!);
      if (result.removed && result.sessionPath) {
        const notice = await restoreWithdrawnDraft(result.sessionPath, result.withdrawn, result.namespace);
        // Only now is the text safe on this device; before this the daemon's
        // journal is the sole copy and must survive a failed save.
        await controller.acknowledgeQueueRecovery(result.sessionPath, result.withdrawn.recoveryId, result.namespace);
        if (notice && store.getState().sessionPath === result.sessionPath
          && getDraftNamespace() === result.namespace) showToast(notice);
      } else delivered();
    }),
    // A steer already lands at the next step; only a follow-up can move up.
    sendNow: row.kind === "followUp" && canPromote ? () => act(row.key, async () => {
      if (!await controller.promoteQueuedMessage(row.text, row.itemId!)) delivered();
    }) : undefined,
    remove: () => act(row.key, async () => {
      const result = await controller.removeQueuedMessage(row.kind, row.text, row.itemId!, false);
      if (!result.removed) delivered();
      else if (result.sessionPath) await controller.acknowledgeQueueRecovery(result.sessionPath, result.withdrawn.recoveryId, result.namespace);
    }),
    removeLabel: "Remove queued message",
  });

  const dropEcho = (commandId: string) => store.getState().apply({ type: "withdrawn", id: `local:${commandId}` });
  // Every outbox removal (Discard after its undo window, the unconfirmed
  // sheet) drops the entry and its echo together and says so when the send
  // had moved on and was kept.
  const removeOutbox = async (entry: QueuedPrompt, cancel: () => Promise<boolean>) => {
    if (!await removeSend(entry.commandId, cancel, dropEcho)) showToast(SEND_KEPT_NOTICE, "info");
  };
  const outboxActions = (entry: QueuedPrompt, key: string) => {
    const actions = pendingIntentActions(entry);
    // A reserved saved row resumes the same transfer after reload/ack loss.
    // Uncertain and dispatching sends never gain edit authority.
    const settled = isInterrupted(entry) || entry.state !== "dispatching" && entry.state !== "accepted"
      && entry.state !== "received" && entry.state !== "running" && entry.state !== "completed" && entry.state !== "forwarded";
    return {
      edit: entry.state === "saved" ? () => act(key, async () => {
        const restored = await actions.edit(async (withdrawn, namespace, recoveryId) => {
          await restoreWithdrawnDraft(entry.sessionPath, withdrawn, namespace, recoveryId, { replaces: entry.recoveryIds });
        });
        if (restored) dropEcho(entry.commandId);
        else showToast("This saved message has moved on.", "info");
      }) : entry.state === "failed" || isInterrupted(entry) ? () => act(key, () => editFailedSend(entry, actions.cancel, dropEcho)) : undefined,
      sendNow: (entry.state === "saved" || entry.state === "uncertain") && !entry.editToken ? () => act(key, async () => {
        const receipt = await actions.retry();
        if (receipt?.state === "failed" || receipt?.state === "uncertain") {
          haptic("error");
          if (receipt.state === "uncertain") showToast(UNCERTAIN_SEND_TOAST, "warn");
          else showErrorToast(receipt.error ?? "Couldn’t send the message.");
        }
      }) : undefined,
      remove: settled ? () => entry.state === "uncertain" ? setDiscard(entry) : undo.discard(entry.commandId, () => removeOutbox(entry, actions.cancel)) : undefined,
      removeLabel: "Discard message",
    };
  };

  if (all.length === 0 && !discard) return null;

  function renderRow(row: QueueRow, sheet: boolean) {
    if (row.kind === "summary") {
      const earlier = row.group === "earlier";
      const expanded = earlier ? showEarlier : showDelivered;
      const toggle = earlier ? setShowEarlier : setShowDelivered;
      const Icon = earlier ? CircleAlertIcon : CheckIcon;
      return (
        <DeliveryNotice
          key={JSON.stringify(row.ids)}
          dismiss={() => dismiss(row.ids)}
          brief={!earlier}
          paused={expanded || reviewing}
          data-testid={earlier ? "queued-earlier-summary" : "queued-delivered-summary"}
          className="ml-auto flex min-h-11 w-fit max-w-full items-center pr-11"
        >
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => toggle(shown => !shown)}
            className="pressable flex min-h-11 min-w-0 flex-1 items-center gap-2 pl-3 text-left text-meta text-muted-foreground"
          >
            <Icon aria-hidden className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate">
              {earlier ? `${row.ids.length} interrupted ${row.ids.length === 1 ? "send" : "sends"} to check` : `${row.ids.length} delivered`}
            </span>
            {expanded
              ? <ChevronUpIcon aria-hidden className="size-3.5 shrink-0" />
              : <ChevronDownIcon aria-hidden className="size-3.5 shrink-0" />}
          </button>
        </DeliveryNotice>
      );
    }
    const actions = row.kind === "outbox" ? outboxActions(row.entry, row.key) : queueActions(row);
    // A bad steering count does not prove delivery; an explicit taken ID does.
    const steeringUnknown = row.kind === "steering" && queued.liveSteered === null && row.itemId?.startsWith("taken-") !== true;
    const busy = busyKeys.has(row.key);
    const outcome = row.kind === "outbox" ? turnOutcome(row.entry) : null;
    const recovery = row.kind === "outbox" && row.entry.state === "failed"
      ? errorRecoveryAction({ message: row.entry.error ?? row.entry.receipt?.error, code: row.entry.receipt?.code }, onChooseModel)
      : undefined;
    const phase = row.kind === "outbox" ? sendPhase(row.entry, isOld(row.entry), linkDown) : null;
    const error = row.kind === "outbox" && row.entry.state === "failed" && (row.entry.error ?? row.entry.receipt?.error);
    const why = error ? humanizeReceiptError(error) : "";
    // The receipt stays short; the hint says what to do. A failed outbox
    // row has no Retry (the command ID is spent): Edit puts it back in
    // the composer and Discard can be undone.
    const hint = row.kind === "outbox" && row.entry.beforeWindow ? "omp may have run this. Check earlier messages before sending this again."
      : outcome === "interrupted" ? "omp stopped before it got to this"
      : row.kind !== "outbox" || outcome ? undefined
      : row.entry.state === "uncertain" ? UNCERTAIN_HINT
      : row.entry.state === "failed" ? (why || undefined)
      : undefined;
    const status = row.kind === "outbox" ? (
      <span role="status" aria-description={hint} className="min-w-0">
        {outcome === "refused" ? "Refused"
          : outcome === "errored" ? "Turn failed"
          : outcome === "stopped" ? "Stopped"
          : outcome === "interrupted" ? "Interrupted"
          : row.entry.state === "uncertain" ? UNCERTAIN_LABEL
          : row.entry.state === "failed" ? "Not sent"
          : phase === "waiting" ? "Waiting"
          : phase === "retrying" ? "Trying again…"
          : phase === "stalled" ? "Not sent"
          : row.entry.state === "saved" ? "Saved"
          : row.entry.state === "running" || row.entry.state === "completed" ? "Delivered"
          : row.entry.state === "accepted" || row.entry.state === "received" || row.entry.state === "forwarded"
            ? heldForAgent(row.entry) ? "Waiting for an agent" : "Queued"
            : "Sending…"}
      </span>
    ) : <span role="status">{steeringUnknown ? "Queue status unknown" : row.taken ? "Read by omp" : KIND_LABEL[row.kind]}</span>;
    const buttons = (
      <>
        {recovery ? (
          <Button type="button" size="sm" className="max-w-full" onClick={() => { setReviewing(false); recovery.onClick(); }}>
            {recovery.icon ? <recovery.icon aria-hidden strokeWidth={1.75} /> : null}
            <span className="truncate">{recovery.label}</span>
          </Button>
        ) : null}
        {actions.edit ? (
          <IconAction Icon={PencilIcon} label="Edit" disabled={busy} onClick={() => {
            setReviewing(false);
            void actions.edit?.();
          }} />
        ) : null}
        {actions.sendNow ? row.kind === "outbox" ? (
          <Button type="button" size="sm" disabled={busy} onClick={actions.sendNow}>
            {row.entry.state === "uncertain"
              ? <><SearchIcon aria-hidden strokeWidth={1.75} />Check</>
              : <><RotateCwIcon aria-hidden strokeWidth={1.75} />Try again</>}
          </Button>
        ) : <IconAction Icon={ArrowUpIcon} label="Send now" tone="accent" disabled={busy} onClick={actions.sendNow} /> : null}
        {actions.remove ? <IconAction Icon={Trash2Icon} label={actions.removeLabel} disabled={busy} onClick={actions.remove} /> : null}
      </>
    );
    const entry = row.kind === "outbox" ? row.entry : null;
    // A matching prompt can be another phone's. Keep our receipt, but
    // show a second copy of the words only if the reader asks to see it.
    const repeated = entry && isPendingIntent(entry) && row.text.trim() && inChat.has(row.text.trim());
    const tone = outcome || steeringUnknown || entry?.state === "uncertain" ? "text-warning"
      : entry?.state === "failed" || phase === "stalled" ? "text-danger" : "text-muted-foreground";
    const receipt = (
      <span className={`flex min-w-0 items-center gap-1.5 text-meta font-medium ${tone}`}>
        <RowGlyph row={row} phase={phase} />
        {status}
      </span>
    );
    const photos = entry && entry.imageCount > 0 ? `${entry.imageCount} photo${entry.imageCount === 1 ? "" : "s"}` : null;
    const explanation = hint || why || (outcome === "refused" ? "The agent received this request but declined it."
      : outcome === "stopped" ? "The turn stopped before the agent finished."
      : outcome === "errored" ? "The agent received the message but the turn failed."
      : steeringUnknown ? "The computer hasn’t confirmed whether the agent has read this."
      : row.kind !== "outbox" ? (row.taken ? "The agent has picked up this message."
        : row.kind === "followUp" ? "Queued for the next turn." : "The agent will see this at its next step.")
      : heldForAgent(row.entry) ? "The computer will send this when an agent is free."
      : isDelivered(row.entry) ? "The computer has this message. It hasn’t appeared in the chat yet."
      : row.entry.state === "dispatching" ? "Waiting for the computer to confirm delivery."
      : undefined);
    const info = explanation ? <p className="break-words text-note text-muted-foreground">{explanation}</p> : null;
    const controls = actions.edit || actions.sendNow || actions.remove || recovery ? (
      <div className="flex min-h-11 flex-wrap items-center justify-end gap-x-3 gap-y-1 px-1.5">{buttons}</div>
    ) : null;
    if (sheet) return (
      <li key={row.notice} data-testid="outbox-entry" data-command-id={entry?.commandId} className="flex min-w-0 flex-col gap-1.5 py-3">
        {receipt}
        {row.text ? <div className="whitespace-pre-wrap text-body [overflow-wrap:anywhere]" dir="auto">{row.text}</div> : null}
        {photos ? <span className="text-meta text-muted-foreground">{photos}</span> : null}
        {info}
        {controls}
      </li>
    );
    return (
      <DeliveryNotice
        key={row.notice}
        dismiss={() => dismiss([row.notice])}
        brief={row.kind === "outbox" ? isDelivered(row.entry) || !!outcome && outcome !== "interrupted" : row.taken}
        paused={reviewing || busy || row.kind === "outbox" && (discard?.commandId === row.entry.commandId
          || !!row.entry.beforeWindow && showEarlier || isDelivered(row.entry) && deliveredIds.length > 1 && showDelivered)}
        data-testid="queued-message"
        data-kind={row.kind}
        data-command-id={entry?.commandId}
        className="ml-auto w-fit min-w-0 max-w-[85%] has-[[open]]:w-full"
      >
        <DeliveryReceipt
          receipt={receipt}
          preview={
            <span className={`ml-auto w-fit max-w-full rounded-[calc(1.125rem*var(--radius-scale,1))] rounded-br-md bg-user-bubble px-4 py-2.5 text-body text-foreground ring-1 ring-border-subtle ring-inset ${repeated ? "hidden group-open/send:block" : "block"}`}>
              <span dir="auto" className="line-clamp-3 whitespace-pre-wrap [overflow-wrap:anywhere] group-open/send:line-clamp-none">{row.text}</span>
              {photos ? <span className="text-meta text-muted-foreground">{photos}</span> : null}
            </span>
          }
        >
          <div className="flex min-h-11 flex-col justify-center gap-1 pr-11 text-right">
            {info}
            {controls}
          </div>
        </DeliveryReceipt>
      </DeliveryNotice>
    );
  }

  return (
    <>
      {rows.length ? (
        <ul data-testid="queued-messages" aria-label="Message delivery" className="mt-4 flex min-w-0 flex-col gap-2">
          {rows.map(row => renderRow(row, false))}
        </ul>
      ) : null}
      <BottomSheet open={reviewing} onOpenChange={setReviewing} title="Outbox" testId="outbox-sheet">
        <ul className="divide-y divide-hairline">{reviewing ? all.map(row => renderRow(row, true)) : null}</ul>
      </BottomSheet>
      <ConfirmSheet
        open={discard !== null}
        onOpenChange={(open) => { if (!open) setDiscard(null); }}
        title="Discard message?"
        description="Your computer may already have it. This only removes the copy here."
        confirmLabel="Discard"
        testId="discard-queued-sheet"
        onConfirm={() => {
          const entry = discard;
          setDiscard(null);
          if (entry) void act(`outbox\u0000${entry.commandId}`, () => removeOutbox(entry, pendingIntentActions(entry).cancel));
        }}
      />
    </>
  );
}

function RowGlyph({ row, phase }: { row: Exclude<QueueRow, { kind: "summary" }>; phase: SendPhase | null }) {
  if (row.kind !== "outbox") {
    const Icon = row.kind === "steering" ? CornerDownRightIcon : ClockIcon;
    return <Icon aria-hidden className="size-3.5 shrink-0" />;
  }
  if (phase === "waiting") return <ClockIcon aria-hidden className="size-3.5 shrink-0" />;
  if (phase === "stalled" || row.entry.state === "uncertain" || row.entry.state === "failed" || turnOutcome(row.entry))
    return <CircleAlertIcon aria-hidden className="size-3.5 shrink-0" />;
  if (row.entry.state === "running" || row.entry.state === "completed")
    return <CheckIcon aria-hidden className="size-3.5 shrink-0" />;
  // The computer holds it: a clock, not a spinner that claims it is in flight.
  if (row.entry.state === "accepted" || row.entry.state === "received" || row.entry.state === "forwarded")
    return <ClockIcon aria-hidden className="size-3.5 shrink-0" />;
  return <Spinner size={16} label={null} className="shrink-0 text-muted-foreground" />;
}
