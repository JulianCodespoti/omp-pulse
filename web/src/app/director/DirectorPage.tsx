import type { JSX, ReactNode } from "react";
import { createPortal } from "react-dom";

import { ScrollArea } from "@/components/ui/scroll-area";
import { Notice } from "../ui/Notice";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { RowSkeleton } from "../ui/Row";

export type PageProps = { active: boolean; toolbar: HTMLElement | null };

/** Keep the sheet state with its page, but the actions in the fixed workspace bar.
 * The pager keeps neighbouring pages mounted, so only one gets the host. */
export function Toolbar({ host, children }: { host: HTMLElement | null; children: ReactNode }): JSX.Element | null {
  return host ? createPortal(children, host) : null;
}

/** The frame of a page in Director's drawer, and the two things it can be before it has its data. */
export function Page({ testId, read, children }: {
  testId: string;
  read: { data: unknown; error: unknown; reload: () => void };
  children: ReactNode;
}): JSX.Element {
  return (
    <ScrollArea data-testid={testId} className="min-h-0 flex-1">
      <div className="flex min-w-0 flex-col gap-5 px-4 pb-7 pt-2 [overflow-wrap:anywhere]">
        {read.data !== undefined ? children
          : read.error ? (
            <Notice tone="danger" action={{ label: "Retry", onClick: read.reload }}>{humanizeDaemonError(read.error)}</Notice>
          ) : (
            <div className="-mx-4"><RowSkeleton subtitle /><RowSkeleton subtitle /><RowSkeleton subtitle /></div>
          )}
      </div>
    </ScrollArea>
  );
}

export function SectionTitle({ children, count, action }: { children: ReactNode; count?: number; action?: ReactNode }): JSX.Element {
  return (
    <div className="mb-2 flex items-center gap-2 px-4">
      <h3 className="text-ui font-medium text-muted-foreground">{children}</h3>
      {count !== undefined ? <span className="text-note tabular-nums text-tertiary">{count.toLocaleString()}</span> : null}
      {action ? <div className="ml-auto">{action}</div> : null}
    </div>
  );
}

/** Used on both rule history and knowledge activity. */
export function EventRow({ marker, children, testId }: { marker: ReactNode; children: ReactNode; testId?: string }): JSX.Element {
  return (
    <li data-testid={testId} className="director-event relative flex items-start gap-3.5 pb-5 last:pb-0">
      <span aria-hidden className="grid size-[22px] shrink-0 place-items-center [&_svg]:size-[18px] [&_svg]:stroke-[1.75]">{marker}</span>
      <div className="min-w-0 flex-1">{children}</div>
    </li>
  );
}

export function Meter({ value, max }: { value: number; max: number }): JSX.Element {
  return (
    <div aria-hidden className="h-1 overflow-hidden rounded-full bg-foreground/10">
      <div className="h-full rounded-full bg-primary-text" style={{ width: `${Math.min(100, 100 * value / Math.max(1, max))}%` }} />
    </div>
  );
}
