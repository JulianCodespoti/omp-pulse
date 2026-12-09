import { ChevronDownIcon, CircleAlertIcon, InfoIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { cn } from "@/lib/utils";
import {
  EXTENSION_INFO_NOTICE_TTL_MS,
  EXTENSION_NOTICE_TTL_MS,
  type ExtensionFeedback as FeedbackState,
  type ExtensionNotice,
} from "../../runtime/extension-feedback";
import { parseNarration, NARRATION_WIDGET_KEY } from "../../runtime/narration";
import { Notice } from "../ui/Notice";
import { NarrationCard, narrationVisible } from "./Narration";
import { PluginNodeView } from "../plugins/NodeView";
import { usePluginSlot } from "../plugins/use-plugin-host";

const MINI_DISMISS =
  "relative -mr-1 flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none after:absolute after:-inset-2 after:content-[''] hover:text-foreground active:bg-surface-3 focus-visible:ring-2 focus-visible:ring-ring";

function firstNoticeLine(text: string): { summary: string; multiline: boolean } {
  const trimmed = text.trim();
  const nl = trimmed.indexOf("\n");
  if (nl < 0) return { summary: trimmed, multiline: trimmed.length > 96 };
  return { summary: trimmed.slice(0, nl).trim(), multiline: true };
}

function CompactExtensionNotice({
  notice,
  onDismiss,
}: {
  notice: ExtensionNotice;
  onDismiss?: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const { summary, multiline } = firstNoticeLine(notice.message);
  const urgent = notice.severity === "warning" || notice.severity === "error";
  const Icon = notice.severity === "error" ? CircleAlertIcon : notice.severity === "warning" ? TriangleAlertIcon : InfoIcon;
  const iconTone = notice.severity === "error" ? "text-danger" : notice.severity === "warning" ? "text-warning" : "text-muted-foreground";
  return (
    <div
      role={urgent ? "alert" : "status"}
      data-testid="extension-notice"
      data-severity={notice.severity}
      className="flex min-w-0 max-w-full flex-col rounded-xl bg-surface-2 px-3 py-1.5 text-muted-foreground shadow-[var(--shadow-float)] ring-1 ring-inset ring-hairline"
    >
      <div className="flex min-h-7 min-w-0 items-center gap-2">
        <Icon aria-hidden className={cn("size-3.5 shrink-0", iconTone)} />
        {multiline ? (
          <button
            type="button"
            aria-expanded={expanded}
            data-testid="extension-notice-toggle"
            onClick={() => setExpanded((open) => !open)}
            className="relative flex min-w-0 flex-1 items-center gap-1.5 text-left outline-none after:absolute after:inset-x-0 after:-inset-y-2 after:content-[''] focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="min-w-0 flex-1 truncate text-foreground">{summary}</span>
            <ChevronDownIcon aria-hidden className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform duration-[var(--dur-fast)] motion-reduce:transition-none", expanded && "rotate-180")} />
          </button>
        ) : (
          <span className="min-w-0 flex-1 truncate text-foreground">{notice.message}</span>
        )}
        {onDismiss ? (
          <button
            type="button"
            aria-label="Dismiss"
            onClick={() => onDismiss(notice.id)}
            className={MINI_DISMISS}
          >
            <XIcon aria-hidden className="size-3.5" />
          </button>
        ) : null}
      </div>
      {expanded ? (
        <pre
          data-testid="extension-notice-detail"
          className="mt-1.5 max-h-40 overflow-y-auto whitespace-pre-wrap break-words border-t border-hairline pt-1.5 font-sans text-meta text-muted-foreground"
        >
          {notice.message}
        </pre>
      ) : null}
    </div>
  );
}

/**
 * Text-only extension surfaces, separate from turn activity and reply
 * requests. Every hook notice above the composer renders as a single compact
 * 1-line pill (expanding only when tapped) and informational/warning notices
 * auto-expire so noisy hooks never claim permanent bottom-of-chat space.
 */
function narrationHidden(widget: { key: string; lines: string[] }): boolean {
  if (widget.key !== NARRATION_WIDGET_KEY) return false;
  const narration = parseNarration(widget.lines);
  return narration !== null && !narrationVisible(narration);
}

export function ExtensionFeedback({
  feedback,
  placement,
  onDismissNotice,
  onDismissAllNotices,
  onDismissStatus,
  onDismissWidget,
  onExpireInfoNotices,
}: {
  feedback: FeedbackState;
  placement: "aboveEditor" | "belowEditor";
  onDismissNotice?: (id: string) => void;
  onDismissAllNotices?: () => void;
  onDismissStatus?: (key: string) => void;
  onDismissWidget?: (key: string) => void;
  onExpireInfoNotices?: () => void;
}) {
  // A narrator with nothing to say (its run finished cleanly) takes no space at all.
  const widgets = feedback.widgets.filter(widget => widget.placement === placement && !narrationHidden(widget));
  const latest = placement === "aboveEditor" ? feedback.notices.at(-1) : undefined;
  const older = placement === "aboveEditor" ? feedback.notices.slice(0, -1) : [];
  // The narrator's terminal footer line repeats its pill, so the phone only shows the pill.
  const statuses = placement === "aboveEditor" ? feedback.statuses.filter(status => status.key !== NARRATION_WIDGET_KEY) : [];
  // The hook returns the slot's views whether or not it retains the slot; only
  // the pill above the composer shows them, or the chip would be drawn twice.
  const slot = usePluginSlot("composer.status", placement === "aboveEditor");
  const plugin = placement === "aboveEditor" ? slot : { ...slot, views: [] };

  // Informational and warning hook notices expire automatically once read.
  const nextExpiryMs = placement === "aboveEditor"
    ? feedback.notices.reduce<number | null>((soonest, n) => {
      if (n.severity === "error") return soonest;
      const ttl = n.severity === "info" ? EXTENSION_INFO_NOTICE_TTL_MS : EXTENSION_NOTICE_TTL_MS;
      const dueAt = n.receivedAt + ttl;
      return soonest === null ? dueAt : Math.min(soonest, dueAt);
    }, null)
    : null;
  useEffect(() => {
    if (nextExpiryMs === null || !onExpireInfoNotices) return;
    const wait = Math.max(0, nextExpiryMs - Date.now());
    const timer = window.setTimeout(onExpireInfoNotices, wait);
    return () => window.clearTimeout(timer);
  }, [nextExpiryMs, onExpireInfoNotices]);

  if (!latest && !older.length && !statuses.length && !widgets.length && !plugin.views.length) return null;
  const loud = latest && latest.severity !== "info" ? latest : undefined;
  const quiet = latest && latest.severity === "info" ? latest : undefined;
  return (
    <section
      aria-label="Extension feedback"
      className="mx-4 mb-1.5 max-h-48 space-y-1.5 overflow-y-auto text-meta"
      data-testid={`extension-feedback-${placement}`}
    >
      {loud ? (
        <CompactExtensionNotice key={loud.id} notice={loud} onDismiss={onDismissNotice} />
      ) : null}
      {quiet || statuses.length || plugin.views.length ? (
        <div
          data-testid="extension-status"
          className="flex w-fit min-w-0 max-w-full flex-wrap items-center gap-x-2.5 gap-y-0.5 rounded-full bg-surface-2 py-1 pl-3 pr-2 text-muted-foreground shadow-[var(--shadow-float)] ring-1 ring-inset ring-hairline"
        >
          {quiet ? (
            <div role="status" className="flex min-w-0 max-w-full items-center gap-1.5">
              <InfoIcon aria-hidden className="size-3.5 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{firstNoticeLine(quiet.message).summary}</span>
              {onDismissNotice ? (
                <button
                  type="button"
                  aria-label="Dismiss notice"
                  onClick={() => onDismissNotice(quiet.id)}
                  className={MINI_DISMISS}
                >
                  <XIcon aria-hidden className="size-3.5" />
                </button>
              ) : null}
            </div>
          ) : null}
          {statuses.map(status => (
            <div key={status.key} role="status" className="flex min-w-0 max-w-full items-center gap-1">
              <span className="min-w-0 truncate">{status.text}</span>
              {onDismissStatus ? (
                <button
                  type="button"
                  aria-label={`Dismiss status ${status.key}`}
                  onClick={() => onDismissStatus(status.key)}
                  className={MINI_DISMISS}
                >
                  <XIcon aria-hidden className="size-3.5" />
                </button>
              ) : null}
            </div>
          ))}
          {plugin.views.length ? (
            <span data-testid="plugin-slot-composer.status" className="flex min-w-0 flex-wrap items-center gap-1.5">
              {plugin.views.map(entry => (
                <span key={entry.pluginId} data-testid="plugin-view" data-plugin={entry.pluginId} className="min-w-0">
                  <PluginNodeView node={entry.view} onAction={(action, item) => plugin.onAction(entry.pluginId, action, item)} />
                </span>
              ))}
            </span>
          ) : null}
        </div>
      ) : null}
      {older.length ? (
        <details className="text-muted-foreground">
          <summary className="flex min-h-11 w-fit cursor-pointer items-center gap-2 rounded-full bg-surface-2 px-3 leading-6 ring-1 ring-inset ring-hairline">
            <span>Earlier extension notices ({older.length})</span>
            {onDismissAllNotices ? (
              <button
                type="button"
                aria-label="Clear extension notices"
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  onDismissAllNotices();
                }}
                className={MINI_DISMISS}
              >
                <XIcon aria-hidden className="size-3.5" />
              </button>
            ) : null}
          </summary>
          <div className="mt-1 space-y-1">
            {older.map(notice => (
              <Notice
                key={notice.id}
                tone={notice.severity === "error" ? "danger" : notice.severity}
                onDismiss={onDismissNotice ? () => onDismissNotice(notice.id) : undefined}
              >
                <span className="whitespace-pre-wrap">{notice.message}</span>
              </Notice>
            ))}
          </div>
        </details>
      ) : null}
      {widgets.map(widget => {
        const narration = widget.key === NARRATION_WIDGET_KEY ? parseNarration(widget.lines) : null;
        if (narration) return <NarrationCard key={widget.key} narration={narration} />;
        return (
          <details key={widget.key} className="rounded-lg bg-surface-1 px-3 text-muted-foreground">
            <summary className="flex min-h-11 cursor-pointer items-center justify-between gap-2 break-words py-2 leading-6">
              <span className="min-w-0 flex-1">{widget.key}</span>
              {onDismissWidget ? (
                <button
                  type="button"
                  aria-label={`Dismiss widget ${widget.key}`}
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    onDismissWidget(widget.key);
                  }}
                  className={MINI_DISMISS}
                >
                  <XIcon aria-hidden className="size-4" />
                </button>
              ) : null}
            </summary>
            <pre className="mb-2 mt-1 whitespace-pre-wrap break-words font-sans text-foreground">{widget.lines.join("\n")}</pre>
          </details>
        );
      })}
    </section>
  );
}
