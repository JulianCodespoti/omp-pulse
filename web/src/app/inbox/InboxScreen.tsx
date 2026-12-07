import { BellIcon, CloudOffIcon, XIcon } from "lucide-react";
import type { JSX } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

import { kindLabel, type InboxItem } from "../../domain/notification-inbox";
import type { OmpSessionController } from "../../runtime/omp-session-controller";
import { EmptyState } from "../ui/EmptyState";
import { Notice } from "../ui/Notice";
import { ScreenHeader } from "../ui/ScreenHeader";
import { StatusDot } from "../ui/Status";
import { useStoreValue } from "../store-hooks";
import { questionState, useInbox } from "./use-inbox";

const QUESTION_TEXT = {
  open: "Still waiting for your answer",
  closed: "No longer waiting for you",
  unknown: null,
} as const;

/**
 * Inbox: this computer's recent notifications, shared with every device paired
 * to it. Opening a row opens its conversation; reading one marks only that row.
 * Dismissing clears a notification for every device but never answers a
 * question. A read-only device lists them and changes nothing.
 */
export function InboxScreen({
  controller,
  onOpen,
  onClose,
}: {
  controller: OmpSessionController;
  onOpen: (item: InboxItem) => void;
  onClose: () => void;
}): JSX.Element {
  const { inbox, state, visible, unread } = useInbox(controller);
  const sessions = useStoreValue(controller.getStore(), (s) => s.sessions);
  const mutable = state.canMutate === true;
  const owed = state.pending.size;
  const hasQuestion = visible.some((item) => item.kind === "needs_input");
  const ids = visible.map((item) => item.notificationId);

  return (
    <main className="flex h-full min-h-0 flex-col overflow-y-auto overscroll-contain bg-background" data-testid="inbox-screen">
      <header className="sticky top-0 z-sticky border-b border-hairline bg-background">
        <ScreenHeader
          title="Inbox"
          onBack={onClose}
          trailing={
            mutable && visible.length > 0 ? (
              <div className="flex shrink-0 items-center pr-2">
                {unread > 0 ? (
                  <Button variant="ghost" size="sm" data-testid="inbox-mark-all" onClick={() => inbox.markRead(ids)}>
                    Mark all read
                  </Button>
                ) : null}
                <Button variant="ghost" size="sm" data-testid="inbox-clear-all" onClick={() => inbox.dismiss(ids)}>
                  Clear all
                </Button>
              </div>
            ) : null
          }
        />
      </header>
      <div className="flex-1 px-4 pb-[calc(env(safe-area-inset-bottom)+1.5rem)] pt-3">
        <div className="flex flex-col gap-2 [&:not(:empty)]:mb-3" aria-live="polite">
          {state.phase === "offline" ? (
            <Notice
              tone="warning"
              icon={CloudOffIcon}
              testId="inbox-offline"
              action={{ label: "Retry", onClick: () => void inbox.refresh() }}
            >
              {visible.length > 0 || owed > 0 ? "Can\u2019t reach your computer. Showing the last list." : "Can\u2019t reach your computer."}
              {owed > 0 ? ` ${owed} ${owed === 1 ? "change" : "changes"} will sync when it\u2019s back.` : ""}
            </Notice>
          ) : null}
          {state.phase === "unauthorized" ? (
            <Notice tone="danger" testId="inbox-unauthorized">
              This phone is no longer paired with this computer.
            </Notice>
          ) : null}
          {state.canMutate === false ? (
            <Notice tone="info" testId="inbox-readonly">
              This device is read only. Notifications you read here stay unread on your other devices.
            </Notice>
          ) : null}
        </div>
        {visible.length > 0 ? (
          <p data-testid="inbox-summary" className="pb-1 text-meta text-muted-foreground">
            {unread > 0 ? `${unread} unread` : "All read"}
          </p>
        ) : null}
        {visible.length === 0 ? (
          state.phase === "idle" || state.phase === "loading" ? (
            <div aria-busy="true" aria-label="Loading notifications" data-testid="inbox-loading" className="flex flex-col gap-1 pt-2">
              {Array.from({ length: 4 }, (_, i) => (
                <div key={i} className="h-14 rounded-lg bg-surface-2/60" />
              ))}
            </div>
          ) : state.phase === "ready" ? (
            <EmptyState
              className="pt-16"
              testId="inbox-empty"
              icon={<BellIcon />}
              title="No notifications"
              description="When an agent finishes or needs you, it shows up here."
            />
          ) : null
        ) : (
          <ul aria-label="Notifications" data-testid="inbox-list" className="m-0 flex list-none flex-col p-0">
            {visible.map((item) => {
              const question = questionState(item, sessions);
              const questionText = question ? QUESTION_TEXT[question] : null;
              return (
                <li
                  key={item.notificationId}
                  data-testid="inbox-row"
                  data-id={item.notificationId}
                  data-read={item.read}
                  data-kind={item.kind}
                  className="flex items-stretch border-b border-hairline last:border-b-0"
                >
                  <button
                    type="button"
                    data-testid="inbox-open"
                    onClick={() => onOpen(item)}
                    className="flex min-h-14 min-w-0 flex-1 items-start gap-3 py-3 pr-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="mt-1.5 flex size-2 shrink-0 items-center justify-center">
                      {item.read ? null : <StatusDot tone={question === "open" ? "warning" : "unread"} size={8} />}
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className={cn("line-clamp-1 text-ui text-foreground", item.read ? "font-normal" : "font-semibold")}>
                        <span className="sr-only">{item.read ? "Read. " : "Unread. "}</span>
                        {item.title || kindLabel(item.kind)}
                      </span>
                      {item.body ? (
                        <span className="line-clamp-2 break-words text-meta text-muted-foreground [overflow-wrap:anywhere]">{item.body}</span>
                      ) : null}
                      <span className="text-meta text-tertiary">
                        {kindLabel(item.kind)}
                        {questionText ? <span data-testid="inbox-question" data-state={question}> · {questionText}</span> : null}
                      </span>
                    </span>
                  </button>
                  {mutable ? (
                    <button
                      type="button"
                      data-testid="inbox-dismiss"
                      aria-label={`Dismiss ${item.title || kindLabel(item.kind)}`}
                      onClick={() => inbox.dismiss([item.notificationId])}
                      className="flex size-12 shrink-0 items-center justify-center self-center rounded-full text-muted-foreground outline-none active:bg-surface-3 focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <XIcon aria-hidden className="size-4" />
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        {hasQuestion && mutable ? (
          <p className="pt-3 text-meta text-muted-foreground" data-testid="inbox-question-note">
            Clearing a question doesn{"\u2019"}t answer it. It stays in its chat.
          </p>
        ) : null}
      </div>
    </main>
  );
}
