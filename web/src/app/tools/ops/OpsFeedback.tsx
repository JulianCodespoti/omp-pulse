import type { ReactNode } from "react";

import { Notice, type NoticeTone } from "@/app/ui/Notice";
import { cn } from "@/lib/utils";

/**
 * What an action on a job or a server did. `inRow` is below the row it was
 * for, on the list's card: words there, since a `Notice` is a card itself.
 */
export function OpsFeedback({ tone, title, inRow, children }: { tone: NoticeTone; title?: ReactNode; inRow: boolean; children: ReactNode }) {
  if (!inRow) return <Notice tone={tone} title={title}>{children}</Notice>;
  return (
    <div
      role={tone === "danger" ? "alert" : "status"}
      className={cn("text-note [overflow-wrap:anywhere]", tone === "danger" ? "text-danger" : "text-tertiary")}
    >
      {title ? <p className="font-medium">{title}</p> : null}
      {children}
    </div>
  );
}
