"use client";

import { ArrowRightIcon, XIcon } from "lucide-react";
import { useMemo, useState } from "react";
import type { JSX } from "react";

import { Button } from "@/components/ui/button";
import { projectName } from "../../domain/recent-projects";
import type { InboxQuickAction, InboxQuickActions } from "../../domain/notification-inbox";
import { readPairingToken } from "../../platform/browser-storage";
import { haptic } from "../../platform/haptic";
import type { OmpSessionController } from "../../runtime/omp-session-controller";
import { DaemonApi } from "../../runtime/rpc-client";
import { showToast } from "../Notices";
import { sessionTitle } from "../session-format";
import { sessionStatus } from "../session-status";
import { useStoreValue } from "../store-hooks";
import { useMeantPress } from "../ui/use-meant-press";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { StatusDot } from "../ui/Status";
import { questionState, useInbox } from "./use-inbox";

interface WaitingOtherChat {
  key: string;
  sessionPath: string;
  title: string;
  project: string | null;
  body: string;
  notificationId?: string;
  quickActions?: InboxQuickActions;
  /** Permission for a tool call, which only its own chat can show. */
  isApproval?: boolean;
}

/**
 * Activity can offer a quick answer to another conversation without
 * covering this one's transcript or interrupting the draft.
 * If the prompt carries `quickActions` (Approve / Deny or 1-3 options), you
 * can answer it in one tap without leaving the chat you're in, so the card then
 * shows all of the question; otherwise Answer opens it over this chat with
 * everything the agent wrote, and X snoozes that card for this visit.
 */
export function FloatingNeedsYouCard({
  controller,
  sessionPath,
  excludeSessionPath = null,
  hidden = false,
  onAnswer,
}: {
  controller: OmpSessionController;
  sessionPath: string | null;
  /** Optional session already surfaced by another banner (skipped when it has no quickActions). */
  excludeSessionPath?: string | null;
  hidden?: boolean;
  /** Open a chat's question over this one. Without it, the card goes to that chat. */
  onAnswer?: (sessionPath: string) => void;
}): JSX.Element | null {
  const { inbox, state, visible } = useInbox(controller);
  const sessions = useStoreValue(controller.getStore(), (s) => s.sessions);
  const [snoozed, setSnoozed] = useState<ReadonlySet<string>>(() => new Set());
  const [answering, setAnswering] = useState<string | null>(null);
  const onlyIfMeant = useMeantPress();

  const waiting = useMemo<WaitingOtherChat[]>(() => {
    if (!sessionPath) return [];
    const bySession = new Map<string, WaitingOtherChat>();

    // First: unread, unresolved needs_input notifications from other chats (these carry quickActions).
    for (const item of visible) {
      if (item.kind !== "needs_input" || item.read || item.dismissed) continue;
      if (!item.sessionPath || item.sessionPath === sessionPath) continue;
      if (item.sessionPath === excludeSessionPath && !item.quickActions?.actions?.length) continue;
      if (questionState(item, sessions) === "closed") continue;
      if (bySession.has(item.sessionPath)) continue;
      const row = sessions.find((s) => s.path === item.sessionPath);
      bySession.set(item.sessionPath, {
        key: item.notificationId,
        sessionPath: item.sessionPath,
        title: row ? sessionTitle(row) : item.title || "Another chat",
        project: row?.cwd ? projectName(row.cwd) : null,
        body: item.body || "Waiting for your input",
        notificationId: item.notificationId,
        quickActions: item.quickActions,
        isApproval: !!row?.sessionState?.pendingApproval,
      });
    }

    // Second: any other session whose live status reports needs-you even if no inbox row exists.
    for (const row of sessions) {
      if (row.path === sessionPath || row.path === excludeSessionPath || bySession.has(row.path)) continue;
      if (sessionStatus(row) !== "needs-you") continue;
      const approval = row.sessionState?.pendingApproval;
      const key = `session:${row.path}:${approval ? "approval" : "ask"}`;
      bySession.set(row.path, {
        key,
        sessionPath: row.path,
        title: sessionTitle(row),
        project: row.cwd ? projectName(row.cwd) : null,
        body: approval ? "Needs approval to continue" : row.pendingAsk?.question ?? "Waiting for your answer",
        isApproval: !!approval,
      });
    }

    return [...bySession.values()].filter((entry) => !snoozed.has(entry.key));
  }, [visible, sessions, sessionPath, excludeSessionPath, snoozed]);

  if (hidden || waiting.length === 0) return null;

  const current = waiting[0]!;
  const extraCount = waiting.length - 1;
  const actions = current.quickActions?.actions?.slice(0, 3) ?? [];

  const snoozeCurrent = () => {
    haptic("selection");
    setSnoozed((prev) => {
      const next = new Set(prev);
      next.add(current.key);
      return next;
    });
  };

  const handleQuickAction = async (action: InboxQuickAction) => {
    if (!current.quickActions || answering) return;
    const token = readPairingToken();
    if (!token) return;
    setAnswering(action.label);
    haptic("light");
    try {
      await new DaemonApi(token).answerDialog(
        current.sessionPath,
        current.quickActions.requestId,
        action.response,
      );
      if (current.notificationId && state.canMutate === true) {
        inbox.markRead([current.notificationId]);
      }
      setSnoozed((prev) => {
        const next = new Set(prev);
        next.add(current.key);
        return next;
      });
      showToast(`Sent “${action.label}” to ${current.title}`, "info");
    } catch (e: unknown) {
      showToast(humanizeDaemonError(e), "warn");
    } finally {
      setAnswering(null);
    }
  };

  const handleOpen = () => {
    haptic("light");
    if (onAnswer && !current.isApproval) return onAnswer(current.sessionPath);
    if (current.notificationId && state.canMutate === true) {
      inbox.markRead([current.notificationId]);
    }
    void controller.openSession(current.sessionPath);
  };

  return (
    <div
      role="status"
      data-testid="floating-needs-you"
      className="pointer-events-auto w-full rounded-xl border border-warning/30 bg-surface-2/95 p-3.5 shadow-[var(--shadow-float)] backdrop-blur-md motion-safe:animate-[fade-in_var(--dur-fast)_var(--ease-smooth)]"
    >
      <div className="flex items-start gap-2.5">
        <span className="mt-1.5 shrink-0">
          <StatusDot tone="warning" size={8} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="min-w-0 truncate text-ui font-medium text-foreground">
              {current.title}
            </span>
            {current.project ? (
              <span className="shrink-0 text-meta text-muted-foreground">· {current.project}</span>
            ) : null}
            {extraCount > 0 ? (
              <span className="ml-auto shrink-0 rounded-full bg-warning-tint px-2 py-0.5 text-meta font-medium text-warning tabular-nums">
                +{extraCount}
              </span>
            ) : null}
          </div>
          <p className={actions.length
            ? "mt-0.5 max-h-40 overflow-y-auto whitespace-pre-line text-meta text-muted-foreground"
            : "mt-0.5 line-clamp-2 text-meta text-muted-foreground"}>{current.body}</p>
        </div>
        <button
          type="button"
          aria-label="Dismiss waiting chat alert"
          data-testid="floating-needs-you-dismiss"
          onClick={snoozeCurrent}
          className="relative flex size-8 shrink-0 items-center justify-center rounded-full text-muted-foreground after:absolute after:-inset-1.5 after:content-[''] active:bg-surface-3"
        >
          <XIcon aria-hidden className="size-4" />
        </button>
      </div>

      {/* The next chat's request has buttons of its own, or a finger on this one's Approve would approve that. */}
      <div key={current.key} onClickCapture={onlyIfMeant} className="mt-2.5 flex flex-wrap items-center gap-1.5">
        {actions.map((act, idx) => (
          <Button
            key={act.label}
            type="button"
            size="sm"
            variant={idx === 0 ? "primary" : "secondary"}
            disabled={answering !== null}
            onClick={() => void handleQuickAction(act)}
            className="h-8 rounded-full px-3 text-meta"
          >
            {answering === act.label ? "Sending…" : act.label}
          </Button>
        ))}
        <Button
          type="button"
          size="sm"
          variant={actions.length > 0 ? "ghost" : "secondary"}
          disabled={answering !== null}
          onClick={handleOpen}
          data-testid="floating-needs-you-open"
          className="ml-auto h-8 gap-1 rounded-full px-3 text-meta"
        >
          {onAnswer && !current.isApproval ? "Answer" : "Open"}
          <ArrowRightIcon aria-hidden className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}
