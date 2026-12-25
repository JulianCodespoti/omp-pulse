import { ActivityIcon, ChevronRightIcon, CircleAlertIcon, InfoIcon, PuzzleIcon, RotateCwIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { useEffect, useImperativeHandle, useMemo, useState, type Ref, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import {
  EXTENSION_INFO_NOTICE_TTL_MS,
  EXTENSION_NOTICE_TTL_MS,
  type ExtensionFeedback as FeedbackState,
  type ExtensionNotice,
} from "../../runtime/extension-feedback";
import { cn } from "@/lib/utils";
import { parseNarration, NARRATION_WIDGET_KEY } from "../../runtime/narration";
import { PluginNodeView } from "../plugins/NodeView";
import { usePluginSlot } from "../plugins/use-plugin-host";
import { EmptyState } from "../ui/EmptyState";
import { IconAction } from "../ui/IconAction";
import { LazyMount } from "../ui/LazyMount";
import { BottomSheet } from "../ui/Sheet";
import { NarrationCard, narrationVisible } from "./Narration";

export type ExtensionReader = { open: () => void; close: () => void };

const severity = { error: 2, warning: 1, info: 0 };

function useUpdates(feedback: FeedbackState, retain: boolean) {
  // Only the chat retains the slot. Opening the + menu must not start another poller.
  const plugin = usePluginSlot("composer.status", retain);
  const { statuses, widgets, narration } = useMemo(() => {
    const narrator = feedback.widgets.find(widget => widget.key === NARRATION_WIDGET_KEY);
    const narration = narrator ? parseNarration(narrator.lines) : null;
    return {
      narration,
      // The terminal's stage caption repeats the brief. An unknown widget format
      // still belongs in the reader as plain text, never as raw JSON in chat.
      statuses: feedback.statuses.filter(status => status.key !== NARRATION_WIDGET_KEY),
      widgets: feedback.widgets.filter(widget => !narration || widget !== narrator),
    };
  }, [feedback.statuses, feedback.widgets]);
  const count = feedback.notices.length + statuses.length + widgets.length + plugin.views.length;
  return { count, statuses, widgets, narration, plugin };
}

export function ExtensionMenuItem({ feedback, onOpen }: { feedback: FeedbackState; onOpen: () => void }) {
  const { count } = useUpdates(feedback, false);
  if (!count) return null;
  return (
    <DropdownMenuItem data-testid="composer-extensions" onClick={onOpen}>
      <PuzzleIcon aria-hidden />Extensions
      <span className="ml-auto text-meta text-tertiary tabular-nums">{count}</span>
    </DropdownMenuItem>
  );
}

function NoticeIcon({ kind, className = "size-4" }: { kind: ExtensionNotice["severity"]; className?: string }) {
  if (kind === "error") return <CircleAlertIcon aria-hidden className={cn("shrink-0 text-danger", className)} strokeWidth={1.75} />;
  if (kind === "warning") return <TriangleAlertIcon aria-hidden className={cn("shrink-0 text-warning", className)} strokeWidth={1.75} />;
  return <InfoIcon aria-hidden className={cn("shrink-0 text-muted-foreground", className)} strokeWidth={1.75} />;
}

// `RowGroup` and `Row` by hand: a report can be 32 KB long, and a `Row` stops at two lines.
const GROUP_TITLE = "text-ui font-medium text-muted-foreground";
const CARD = "divide-y divide-hairline overflow-hidden rounded-xl bg-card";
const CARD_ROW = "flex items-start gap-3.5 pl-4 pr-2.5 text-row";
const CARD_ICON = "mt-[15px] size-[22px]";
const CARD_TEXT = "min-w-0 flex-1 whitespace-pre-wrap py-3.5 leading-6";

/** A terminal omp keeps the extension it started with, so an update reaches it only after a restart. */
export function OutdatedExtension() {
  return (
    <section data-testid="extension-outdated" className="flex items-start gap-3.5 rounded-xl bg-card px-4 py-3.5">
      <RotateCwIcon aria-hidden className="size-[22px] shrink-0" strokeWidth={1.75} />
      <div className="min-w-0">
        <h3 className="text-row">Restart omp on your computer</h3>
        <p className="mt-0.5 text-note text-tertiary">
          It started before Pulse was updated. Close it, then run <code className="whitespace-nowrap">omp --continue</code>.
        </p>
      </div>
    </section>
  );
}

/** One live line, never a stack of banners. Reading the full text happens in
 * a sheet so even a 32 KB hook report cannot move the input or hide Send. */
export function ExtensionFeedback({
  feedback, reader, activity, quiet, onDismissNotice, onDismissAllNotices, onDismissStatus, onDismissWidget, onExpireInfoNotices,
}: {
  feedback: FeedbackState;
  reader?: Ref<ExtensionReader>;
  activity?: ReactNode;
  quiet?: boolean;
  onDismissNotice?: (id: string) => void;
  onDismissAllNotices?: () => void;
  onDismissStatus?: (key: string) => void;
  onDismissWidget?: (key: string) => void;
  onExpireInfoNotices?: () => void;
}) {
  const [open, setOpen] = useState(false);
  useImperativeHandle(reader, () => ({ open: () => setOpen(true), close: () => setOpen(false) }), []);
  const { count, statuses, widgets, narration, plugin } = useUpdates(feedback, true);
  // A successful hook that fires after a failure must not bury the error.
  // Within each severity show the most recent first, including after replay.
  const notices = useMemo(() => [...feedback.notices].reverse().sort((a, b) =>
    severity[b.severity] - severity[a.severity]), [feedback.notices]);
  // Routine reports stay in Activity, but a requested command can finish
  // asynchronously with its only result (including failure) in this stream.
  const first = quiet ? undefined : notices.find(n => n.severity !== "info" || n.commandOutput);
  const nextExpiry = notices.reduce((soonest, n) => {
    if (n.severity === "error") return soonest;
    const ttl = n.severity === "info" ? EXTENSION_INFO_NOTICE_TTL_MS : EXTENSION_NOTICE_TTL_MS;
    return Math.min(soonest, n.receivedAt + ttl);
  }, Infinity);
  useEffect(() => {
    // Don't pull text out from under a reader. Keep the original deadline on close.
    if (open || !Number.isFinite(nextExpiry) || !onExpireInfoNotices) return;
    const timer = window.setTimeout(onExpireInfoNotices, Math.max(0, nextExpiry - Date.now()));
    return () => window.clearTimeout(timer);
  }, [open, nextExpiry, onExpireInfoNotices]);

  return (
    <>
      {!quiet && !first && narration && narrationVisible(narration) ? <NarrationCard narration={narration} /> : null}
      {first ? (
        <div key={first.id} role="alert"
          data-testid="extension-notice" data-severity={first.severity}
          className="mx-4 flex min-w-0 items-center gap-3 text-meta"
        >
          <button
            type="button" aria-haspopup="dialog" data-testid="extension-notice-toggle" onClick={() => setOpen(true)}
            className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-lg text-left outline-none active:bg-surface-1 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <NoticeIcon kind={first.severity} />
            <span className="min-w-0 truncate">{first.message.trim().split("\n", 1)[0]}</span>
            {notices.length > 1 ? <span className="shrink-0 text-tertiary">+{notices.length - 1}</span> : null}
            <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-tertiary" />
          </button>
          {onDismissNotice ? <IconAction Icon={XIcon} label="Dismiss notice" onClick={() => onDismissNotice(first.id)} /> : null}
        </div>
      ) : null}
      <LazyMount open={open} onClose={() => setOpen(false)}>
        <BottomSheet title={activity ? "Activity" : "Extensions"} open={open} onOpenChange={setOpen} testId="extension-sheet">
          <div className="flex flex-col gap-6 pb-2 text-ui [overflow-wrap:anywhere]">
            {open ? activity : null}
            {(quiet || first) && narration && narrationVisible(narration) ? <NarrationCard narration={narration} card /> : null}
            {!count ? <EmptyState icon={<PuzzleIcon />} title="Nothing yet" className="hidden only:flex" /> : null}
            {notices.length ? (
              <section>
                <div className="flex items-center justify-between gap-3 pb-2 pl-4">
                  <h3 className={GROUP_TITLE}>Notices</h3>
                  {onDismissAllNotices && notices.length > 1 ? (
                    <Button type="button" size="sm" onClick={onDismissAllNotices}>Clear</Button>
                  ) : null}
                </div>
                <div className={CARD}>
                  {notices.map(notice => (
                    <div key={notice.id} className={CARD_ROW}>
                      <NoticeIcon kind={notice.severity} className={CARD_ICON} />
                      <p data-testid="extension-notice-detail" className={CARD_TEXT}>{notice.message}</p>
                      {onDismissNotice ? <IconAction Icon={XIcon} label="Dismiss notice" className="mt-2.5" onClick={() => onDismissNotice(notice.id)} /> : null}
                    </div>
                  ))}
                </div>
              </section>
            ) : null}
            {statuses.length ? (
              <section data-testid="extension-statuses">
                <h3 className={cn(GROUP_TITLE, "px-4 pb-2")}>Status</h3>
                <div className={CARD}>
                  {statuses.map(status => (
                    <div key={status.key} data-testid="extension-status-item" className={CARD_ROW}>
                      <ActivityIcon aria-hidden className={cn("shrink-0", CARD_ICON)} strokeWidth={1.75} />
                      <p className={CARD_TEXT}>{status.text}</p>
                      {onDismissStatus ? <IconAction Icon={XIcon} label={`Dismiss status ${status.key}`} className="mt-2.5" onClick={() => onDismissStatus(status.key)} /> : null}
                    </div>
                  ))}
                </div>
              </section>
            ) : null}
            {widgets.map(widget => (
              <section key={widget.key} data-testid="extension-widget" data-placement={widget.placement}>
                <div className="flex items-center gap-2 pb-2 pl-4 pr-2.5">
                  <h3 className={cn(GROUP_TITLE, "min-w-0 flex-1")}>{widget.key}</h3>
                  {onDismissWidget ? <IconAction Icon={XIcon} label={`Dismiss widget ${widget.key}`} onClick={() => onDismissWidget(widget.key)} /> : null}
                </div>
                <pre className="whitespace-pre-wrap rounded-xl bg-card px-4 py-3.5 font-sans text-row leading-6">{widget.lines.join("\n")}</pre>
              </section>
            ))}
            {plugin.views.length ? (
              <div data-testid="plugin-slot-composer.status" className="space-y-6">
                {plugin.views.map(entry => (
                  <section key={entry.pluginId} data-testid="plugin-view" data-plugin={entry.pluginId}>
                    <h3 className={cn(GROUP_TITLE, "px-4 pb-2")}>{entry.pluginName}</h3>
                    <PluginNodeView node={entry.view} onAction={(action, item) => {
                      setOpen(false);
                      plugin.onAction(entry.pluginId, action, item);
                    }} />
                  </section>
                ))}
              </div>
            ) : null}
          </div>
        </BottomSheet>
      </LazyMount>
    </>
  );
}
