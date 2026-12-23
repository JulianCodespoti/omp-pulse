import { ChevronRightIcon, CircleAlertIcon, InfoIcon, PuzzleIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { useEffect, useImperativeHandle, useMemo, useState, type Ref, type ReactNode } from "react";

import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import {
  EXTENSION_INFO_NOTICE_TTL_MS,
  EXTENSION_NOTICE_TTL_MS,
  type ExtensionFeedback as FeedbackState,
  type ExtensionNotice,
} from "../../runtime/extension-feedback";
import { parseNarration, NARRATION_WIDGET_KEY } from "../../runtime/narration";
import { PluginNodeView } from "../plugins/NodeView";
import { usePluginSlot } from "../plugins/use-plugin-host";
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
      <span className="ml-auto text-meta text-muted-foreground tabular-nums">{count}</span>
    </DropdownMenuItem>
  );
}

function NoticeIcon({ kind }: { kind: ExtensionNotice["severity"] }) {
  if (kind === "error") return <CircleAlertIcon aria-hidden className="size-4 shrink-0 text-danger" />;
  if (kind === "warning") return <TriangleAlertIcon aria-hidden className="size-4 shrink-0 text-warning" />;
  return <InfoIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />;
}

function Dismiss({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button" aria-label={label} onClick={onClick}
      className="-mr-2 flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none active:bg-surface-3 focus-visible:ring-2 focus-visible:ring-ring"
    >
      <XIcon aria-hidden className="size-4" />
    </button>
  );
}

/** A terminal omp keeps the extension it started with, so an update reaches it only after a restart. */
export function OutdatedExtension() {
  return (
    <section data-testid="extension-outdated" className="py-3 leading-6">
      <h3 className="font-medium">Restart omp on your computer</h3>
      <p className="text-muted-foreground">
        This chat’s omp started before Pulse was last updated and still runs the old Pulse extension. Close it and open the chat again with <code className="whitespace-nowrap">omp --continue</code>.
      </p>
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
          className="mx-4 flex min-w-0 items-center gap-1 text-meta"
        >
          <button
            type="button" aria-haspopup="dialog" data-testid="extension-notice-toggle" onClick={() => setOpen(true)}
            className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-lg text-left outline-none active:bg-surface-1 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <NoticeIcon kind={first.severity} />
            <span className="min-w-0 truncate">{first.message.trim().split("\n", 1)[0]}</span>
            {notices.length > 1 ? <span className="shrink-0 text-muted-foreground">+{notices.length - 1}</span> : null}
            <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          </button>
          {onDismissNotice ? <Dismiss label="Dismiss notice" onClick={() => onDismissNotice(first.id)} /> : null}
        </div>
      ) : null}
      <LazyMount open={open} onClose={() => setOpen(false)}>
        <BottomSheet title={activity ? "Activity" : "Extensions"} open={open} onOpenChange={setOpen} testId="extension-sheet">
          <div className="divide-y divide-hairline pb-2 text-ui [overflow-wrap:anywhere]">
            {open ? activity : null}
            {(quiet || first) && narration && narrationVisible(narration) ? <NarrationCard narration={narration} /> : null}
            {!count ? <p className="hidden py-4 text-muted-foreground only:block">{activity ? "No recent activity." : "No extension updates."}</p> : null}
            {notices.length ? (
              <section className="pb-3">
                <div className="flex min-h-11 items-center justify-between text-meta font-medium text-muted-foreground">
                  <h3>Notices</h3>
                  {onDismissAllNotices && notices.length > 1 ? (
                    <button type="button" className="min-h-11 px-2 text-primary-text" onClick={onDismissAllNotices}>Clear notices</button>
                  ) : null}
                </div>
                {notices.map(notice => (
                  <div key={notice.id} className="flex items-start gap-2.5">
                    <span className="mt-3.5"><NoticeIcon kind={notice.severity} /></span>
                    <p data-testid="extension-notice-detail" className="min-w-0 flex-1 whitespace-pre-wrap py-2.5 leading-6">{notice.message}</p>
                    {onDismissNotice ? <Dismiss label="Dismiss notice" onClick={() => onDismissNotice(notice.id)} /> : null}
                  </div>
                ))}
              </section>
            ) : null}
            {statuses.length ? (
              <section data-testid="extension-statuses" className="py-3">
                <h3 className="mb-1 text-meta font-medium text-muted-foreground">Status</h3>
                {statuses.map(status => (
                  <div key={status.key} data-testid="extension-status-item" className="flex items-start gap-2">
                    <p className="min-w-0 flex-1 whitespace-pre-wrap py-2.5 leading-6">{status.text}</p>
                    {onDismissStatus ? <Dismiss label={`Dismiss status ${status.key}`} onClick={() => onDismissStatus(status.key)} /> : null}
                  </div>
                ))}
              </section>
            ) : null}
            {widgets.map(widget => (
              <section key={widget.key} data-testid="extension-widget" data-placement={widget.placement} className="py-3">
                <div className="flex items-center gap-2">
                  <h3 className="min-w-0 flex-1 text-meta font-medium text-muted-foreground">{widget.key}</h3>
                  {onDismissWidget ? <Dismiss label={`Dismiss widget ${widget.key}`} onClick={() => onDismissWidget(widget.key)} /> : null}
                </div>
                <pre className="whitespace-pre-wrap font-sans leading-6">{widget.lines.join("\n")}</pre>
              </section>
            ))}
            {plugin.views.length ? (
              <div data-testid="plugin-slot-composer.status" className="space-y-4 py-4">
                {plugin.views.map(entry => (
                  <section key={entry.pluginId} data-testid="plugin-view" data-plugin={entry.pluginId}>
                    <h3 className="mb-2 text-meta font-medium text-muted-foreground">{entry.pluginName}</h3>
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
