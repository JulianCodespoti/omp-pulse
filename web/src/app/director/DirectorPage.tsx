import type { JSX, ReactNode } from "react";

import { ScrollArea } from "@/components/ui/scroll-area";
import { Notice } from "../ui/Notice";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { RowSkeleton } from "../ui/Row";

/** The frame of a page in Director's drawer, and the two things it can be before it has its data. */
export function Page({ testId, read, children }: {
  testId: string;
  read: { data: unknown; error: unknown; reload: () => void };
  children: ReactNode;
}): JSX.Element {
  return (
    <ScrollArea data-testid={testId} className="min-h-0 flex-1">
      <div className="flex flex-col gap-6 px-4 pb-6 pt-4">
        {read.data !== undefined ? children
          : read.error ? (
            <Notice tone="danger" action={{ label: "Try again", onClick: read.reload }}>{humanizeDaemonError(read.error)}</Notice>
          ) : (
            <div className="-mx-4"><RowSkeleton subtitle /><RowSkeleton subtitle /><RowSkeleton subtitle /></div>
          )}
      </div>
    </ScrollArea>
  );
}
