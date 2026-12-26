import { ChevronDownIcon, CircleAlertIcon, CircleCheckIcon, InfoIcon, TriangleAlertIcon, XIcon, type LucideIcon } from "lucide-react";
import type { JSX, ReactNode } from "react";

import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import type { RecoveryAction } from "./error-recovery";

export type NoticeTone = "info" | "success" | "warning" | "danger";

const TONE: Record<NoticeTone, { icon: string; Icon: LucideIcon }> = {
  info: { icon: "text-muted-foreground", Icon: InfoIcon },
  success: { icon: "text-success", Icon: CircleCheckIcon },
  warning: { icon: "text-warning", Icon: TriangleAlertIcon },
  danger: { icon: "text-danger", Icon: CircleAlertIcon },
};

/**
 * The one in-context notice. Every flow with something to say where the
 * person is looking (a search that failed, a folder that will not list, a
 * save that worked) renders this, so it looks and reads the same everywhere.
 * Transient messages that belong to no place use `showToast` instead.
 *
 * A quiet card: the icon carries the tone, the message says what happened, and
 * at most one pill is the way out. Its targets are 48px whatever the text size. `details` is folded supporting
 * detail: never fold a consequence away because its copy is long.
 *
 * Copy must already be human: pass daemon or exception text through
 * `humanizeDaemonError` first.
 */
export function Notice({
  tone,
  title,
  children,
  action,
  icon,
  details,
  onDismiss,
  floating = false,
  className,
  testId,
}: {
  tone: NoticeTone;
  title?: ReactNode;
  children: ReactNode;
  action?: RecoveryAction & { busy?: boolean };
  icon?: LucideIcon;
  details?: ReactNode;
  onDismiss?: () => void;
  /** Over other content (the transcript) rather than on the page: it brings its own surface. */
  floating?: boolean;
  className?: string;
  testId?: string;
}): JSX.Element {
  const t = TONE[tone];
  const urgent = tone === "danger" || tone === "warning";
  const Icon = icon ?? t.Icon;
  const ActionIcon = action?.icon;
  return (
    <div
      role={urgent ? "alert" : "status"}
      data-slot="notice"
      data-tone={tone}
      data-testid={testId}
      className={cn("flex min-h-[48px] min-w-0 flex-wrap items-start gap-x-3 rounded-xl px-4 text-left text-ui text-foreground", floating ? "pointer-events-auto w-full glass-toast" : "bg-card", className)}
    >
      {/* Keep the status in the icon slot: widening Retry would rewrap the
          advice and move the button that the reader just tapped. */}
      {action?.busy ? (
        <Spinner size={20} label={null} className={cn("mt-3", t.icon)} />
      ) : (
        <Icon aria-hidden className={cn("mt-3 size-[20px] shrink-0", t.icon)} strokeWidth={1.75} />
      )}
      {/* At a large font on a narrow phone the message wraps beside the
          action; only below 120px of room does the action drop to its own
          line, end-aligned, rather than squeezing the message to one syllable
          per line. */}
      <div className="flex min-w-[120px] flex-1 flex-col gap-0.5 py-3 [overflow-wrap:anywhere]">
        {title ? <p className="font-medium">{title}</p> : null}
        <div className={cn("min-w-0 break-words", title && "text-note text-muted-foreground")}>{children}</div>
      </div>
      {action || onDismiss ? (
        <div className="ml-auto flex max-w-full items-center">
          {action ? (
            <button
              type="button"
              disabled={action.busy}
              aria-busy={action.busy}
              onClick={action.onClick}
              className={cn(
                "pressable relative my-[8px] flex min-h-[32px] min-w-[48px] max-w-full items-center justify-center gap-1.5 whitespace-nowrap rounded-full bg-foreground/10 px-[14px] text-ui font-medium text-foreground after:absolute after:inset-x-0 after:-inset-y-[8px] after:content-[''] active:bg-foreground/16 disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-ring",
                !onDismiss && "-mr-[4px]",
              )}
            >
              {ActionIcon ? <ActionIcon aria-hidden className="size-4 shrink-0" strokeWidth={1.75} /> : null}
              {action.label}
            </button>
          ) : null}
          {onDismiss ? (
            <button
              type="button"
              aria-label="Dismiss"
              onClick={onDismiss}
              className="pressable -mr-[12px] flex size-[48px] shrink-0 items-center justify-center rounded-full text-tertiary active:bg-surface-3 focus-visible:outline-2 focus-visible:outline-ring"
            >
              <XIcon aria-hidden className="size-[17px]" strokeWidth={1.75} />
            </button>
          ) : null}
        </div>
      ) : null}
      {details ? <NoticeDetails className="basis-full pl-[32px]">{details}</NoticeDetails> : null}
    </div>
  );
}

/** Keep causes and safety consequences visible; disclose only supporting detail. */
export function NoticeDetails({ children, summary = "Details", className }: { children: ReactNode; summary?: string; className?: string }): JSX.Element {
  return (
    <details className={cn("group/notice-details min-w-0 text-meta text-tertiary", className)}>
      <summary className="flex min-h-[48px] w-fit max-w-full cursor-pointer list-none items-center gap-2 rounded-md py-2 outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <ChevronDownIcon aria-hidden className="size-4 shrink-0 transition-transform group-open/notice-details:rotate-180" strokeWidth={1.5} />
        <span className="min-w-0 break-words">{summary}</span>
      </summary>
      <div className="min-w-0 space-y-2 pb-2 [overflow-wrap:anywhere]">{children}</div>
    </details>
  );
}
