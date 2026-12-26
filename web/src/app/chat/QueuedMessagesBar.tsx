"use client";

import { ArrowUpIcon, CheckIcon, ChevronDownIcon, ChevronUpIcon, CircleAlertIcon, ClockIcon, CornerDownRightIcon, PencilIcon, RotateCwIcon, SearchIcon, Trash2Icon, XIcon } from "lucide-react";
import { useLayoutEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useStoreValue } from "@/app/store-hooks";
import { showErrorToast, showToast } from "@/app/Notices";
import { SEND_KEPT_NOTICE, UNCERTAIN_HINT, UNCERTAIN_LABEL, UNCERTAIN_SEND_TOAST } from "@/app/send-copy";
import { IconAction } from "@/app/ui/IconAction";
import { NoticeDetails } from "@/app/ui/Notice";
import { ConfirmSheet } from "@/app/ui/Sheet";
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
import { PendingQueueActions } from "./pending-queue-actions";
import { restoreWithdrawnDraft } from "../composer/withdrawn-draft";
import { editFailedSend, removeSend, sendPhase, useSendLinkDown, useSlowSend, useUndoableDiscard, type SendPhase } from "../parts/QueuedMessage";
import { getDraftNamespace } from "../composer/use-draft";

type QueueRow =
  | { kind: "steering" | "followUp"; text: string; key: string; taken: boolean; itemId?: string }
  | { kind: "outbox"; text: string; key: string; entry: PendingSend }
  | { kind: "summary"; key: string; group: "delivered" | "earlier"; count: number };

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
 * The one queue surface, directly above the composer card: messages omp is
 * holding or has taken into the active response (its own `queue_update`
 * snapshot), and durable sends with no transcript bubble yet. Only held rows
 * offer Edit/Remove: being taken into the response is not evidence that the
 * provider has acted on the instruction.
 *
 * Discarding a durable send may lose images and is the device's sole record
 * of the message, so it is undoable for a few seconds (saved/refused) or asks
 * first (unconfirmed: it may already have arrived). A queued omp message is
 * one tap, as in the terminal; Edit keeps its original text and photos.
 */
export function QueuedMessagesBar({ controller, pending, onChooseModel }: {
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
  const [showEarlier, setShowEarlier] = useState(false);
  const undo = useUndoableDiscard();
  const isOld = useSlowSend(pending);
  const linkDown = useSendLinkDown();
  useLayoutEffect(() => {
    inflight.reset();
    setBusyKeys(new Set());
    setDiscard(null);
    setShowEarlier(false);
    return () => inflight.reset();
  }, [inflight, sessionPath, controller]);

  // The file or a queue chip can beat confirmation of our own send. Keep
  // this device's status without printing the same prompt twice.
  const checking = pending.some(entry => isPendingIntent(entry) && entry.text);
  const messages = useStoreValue(store, state => checking ? state.messages : null);
  const inChat = new Set(messages?.flatMap(message => message.sourceEntryId ? typedText(message)?.trim() ?? [] : []));
  if (checking) for (const text of [...queued.steering, ...queued.followUp]) inChat.add(text.trim());
  const counts = new Map<string, number>();
  const visible = pending.filter(entry => !undo.hidden.has(entry.commandId));
  // Several delivered-but-unconfirmed sends (the transcript row can lag, or
  // never match across a clock difference) would otherwise stack one
  // spinner row each and fill the screen above the composer.
  const deliveredCount = visible.filter(isDelivered).length;
  const collapseDelivered = deliveredCount > 1;
  const earlierCount = visible.filter(entry => entry.beforeWindow).length;
  const rows: QueueRow[] = [
    ...(collapseDelivered ? [{ kind: "summary" as const, key: "summary\u0000delivered", group: "delivered" as const, count: deliveredCount }] : []),
    ...(earlierCount ? [{ kind: "summary" as const, key: "summary\u0000earlier", group: "earlier" as const, count: earlierCount }] : []),
    ...visible.filter(entry => entry.beforeWindow ? showEarlier : !collapseDelivered || showDelivered || !isDelivered(entry))
      .map((entry) => ({ kind: "outbox" as const, text: entry.text, key: `outbox\u0000${entry.commandId}`, entry })),
    // The owner marks messages it has taken out of the queue with a taken- ID.
    ...[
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
      return { ...row, key: `${id}\u0000${n}` };
    }),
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

  if (rows.length === 0 && !discard) return null;

  // The reply can beat Android's next outbox hint by several frames. When
  // the words are already there, put this phone's status beside Steer / Queue
  // instead of lifting the conversation by a whole row just to put it back.
  // A matching prompt can be someone else's: keep our copy and its actions.
  const only = rows.length === 1 ? rows[0] : null;
  const compact = only?.kind === "outbox" && only.text.trim() !== "" && inChat.has(only.text.trim())
    && !only.entry.imageCount && !only.entry.editToken && sendPhase(only.entry, isOld(only.entry), linkDown) === "sending";

  return (
    <>
      {rows.length > 0 ? (
        <ul
          data-testid="queued-messages"
          aria-label="Message delivery"
          className={compact
            ? "order-last mb-1 ml-auto max-w-full has-[[open]]:order-first has-[[open]]:w-full"
            : "mb-1.5 flex w-full flex-col divide-y divide-hairline overflow-hidden rounded-xl bg-card"}
        >
          {rows.map((row) => {
            if (row.kind === "summary") {
              const earlier = row.group === "earlier";
              const expanded = earlier ? showEarlier : showDelivered;
              const toggle = earlier ? setShowEarlier : setShowDelivered;
              const Icon = earlier ? CircleAlertIcon : CheckIcon;
              return (
                <li key={row.key} data-testid={earlier ? "queued-earlier-summary" : "queued-delivered-summary"} className="flex min-h-11 items-center">
                  <button
                    type="button"
                    aria-expanded={expanded}
                    onClick={() => toggle(shown => !shown)}
                    className="pressable flex min-h-11 w-full items-center gap-2 px-3 text-left text-ui text-foreground"
                  >
                    <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate">
                      {earlier ? `${row.count} interrupted ${row.count === 1 ? "send" : "sends"} to check` : `${row.count} delivered`}
                    </span>
                    {expanded
                      ? <ChevronUpIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                      : <ChevronDownIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />}
                  </button>
                </li>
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
            const why = row.kind === "outbox" && row.entry.state === "failed" && row.entry.error ? humanizeReceiptError(row.entry.error) : "";
            // The pill stays short; the hint says what to do. A failed outbox
            // row has no Retry (the command ID is spent): Edit puts it back in
            // the composer and Discard can be undone.
            const hint = row.kind === "outbox" && row.entry.beforeWindow ? "omp may have run this. Check earlier messages before sending this again."
              : outcome === "interrupted" ? "omp stopped before it got to this"
              : row.kind !== "outbox" || outcome ? undefined
              : row.entry.state === "uncertain" ? UNCERTAIN_HINT
              : row.entry.state === "failed" ? (why || undefined)
              : undefined;
            const status = row.kind === "outbox" ? (
              <span role="status" aria-description={hint} className="shrink-0 text-meta text-tertiary">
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
            ) : null;
            const buttons = (
              <>
                {recovery ? (
                  <Button type="button" size="sm" className="max-w-full" onClick={recovery.onClick}>
                    {recovery.icon ? <recovery.icon aria-hidden strokeWidth={1.75} /> : null}
                    <span className="truncate">{recovery.label}</span>
                  </Button>
                ) : null}
                {actions.edit ? <IconAction Icon={PencilIcon} label="Edit" disabled={busy} onClick={actions.edit} /> : null}
                {actions.sendNow ? row.kind === "outbox" ? (
                  <Button type="button" size="sm" disabled={busy} onClick={actions.sendNow}>
                    {row.entry.state === "uncertain"
                      ? <><SearchIcon aria-hidden strokeWidth={1.75} />Check</>
                      : <><RotateCwIcon aria-hidden strokeWidth={1.75} />Try again</>}
                  </Button>
                ) : <IconAction Icon={ArrowUpIcon} label="Send now" tone="accent" disabled={busy} onClick={actions.sendNow} /> : null}
                {/* A cross reads as "put this row away"; here it gives up a message that was never sent. */}
                {actions.remove ? row.kind === "outbox" && (row.entry.state === "failed" || outcome === "interrupted") ? (
                  <Button type="button" size="sm" aria-label={actions.removeLabel} disabled={busy} onClick={actions.remove}>
                    <Trash2Icon aria-hidden strokeWidth={1.75} />Discard
                  </Button>
                ) : <IconAction Icon={XIcon} label={actions.removeLabel} disabled={busy} onClick={actions.remove} /> : null}
              </>
            );
            if (compact && row.kind === "outbox") {
              return (
                <li key={row.key} data-testid="queued-message" data-kind={row.kind} data-command-id={row.entry.commandId}>
                  {/* Blurring the editor between press and click moves the target out from under the finger. */}
                  <details className="group/send rounded-xl bg-card" onPointerDown={event => event.preventDefault()}>
                    <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-xl px-3 text-tertiary [&::-webkit-details-marker]:hidden">
                      <RowGlyph row={row} phase={phase} />
                      <span className="sr-only">Your message</span>
                      {status}
                      <ChevronDownIcon aria-hidden className="size-4 group-open/send:rotate-180" />
                    </summary>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 pb-2">
                      <span className="min-w-24 flex-1 truncate text-ui text-foreground">{row.text}</span>
                      {buttons}
                    </div>
                  </details>
                </li>
              );
            }
            return (
              <li
                key={row.key}
                data-testid="queued-message"
                data-kind={row.kind}
                data-command-id={row.kind === "outbox" ? row.entry.commandId : undefined}
                className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5"
              >
                <RowGlyph row={row} phase={phase} />
                {/* Room for a few words of the message: the actions go to a second line before it is cut to nothing. */}
                {row.kind === "outbox" && isPendingIntent(row.entry) && row.text && inChat.has(row.text.trim()) ? (
                  <NoticeDetails summary="Your message" className="min-w-24 flex-1">
                    <span className="block truncate text-ui text-foreground">{row.text}</span>
                  </NoticeDetails>
                ) : <span className="min-w-24 flex-1 truncate text-ui text-foreground">{row.text}</span>}
                {row.kind === "outbox" && row.entry.imageCount > 0 ? (
                  <span className="shrink-0 text-meta tabular-nums text-tertiary">
                    {row.entry.imageCount} photo{row.entry.imageCount === 1 ? "" : "s"}
                  </span>
                ) : null}
                {row.kind !== "outbox" && (row.taken || !row.itemId) ? (
                  <span role="status" className="shrink-0 text-meta text-tertiary">
                    {steeringUnknown ? "Can’t tell if it’s queued" : row.taken ? "Read by omp" : "Queued"}
                  </span>
                ) : null}
                {status}
                {buttons}
                {row.kind === "outbox" && outcome && why ? (
                  <p className="basis-full break-words text-meta text-muted-foreground">{why}</p>
                ) : null}
                {hint ? <p className="basis-full text-meta text-muted-foreground">{hint}</p> : null}
              </li>
            );
          })}
        </ul>
      ) : null}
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
    return <Icon role="img" aria-label={KIND_LABEL[row.kind]} className="size-4 shrink-0 text-muted-foreground" />;
  }
  if (phase === "waiting") return <ClockIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />;
  if (phase === "stalled" || row.entry.state === "uncertain" || row.entry.state === "failed" || turnOutcome(row.entry) === "refused" || isInterrupted(row.entry))
    return <CircleAlertIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />;
  // The computer holds it: a clock, not a spinner that claims it is in flight.
  if (row.entry.state === "accepted" || row.entry.state === "received" || row.entry.state === "forwarded")
    return <ClockIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />;
  return <Spinner size={16} label={null} className="shrink-0 text-muted-foreground" />;
}
