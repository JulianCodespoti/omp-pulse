import { MessageSquarePlusIcon } from "lucide-react";

import { cn } from "@/lib/utils";
import type { CommentSubject } from "@/domain/result-comment";
import { useCommentHost } from "./comment-host";

/**
 * The way from something in a file to a comment on it, over its corner. Shows
 * how many it already has. Nothing where nothing can be sent.
 */
export function CommentPill({ subject, label, className = "absolute bottom-2 right-2", onClick }: {
  subject: CommentSubject | null | undefined;
  /** Written out where there is one picture; a page of many only says it to a screen reader. */
  label?: string;
  className?: string;
  onClick: () => void;
}) {
  const host = useCommentHost(subject?.session);
  if (!host || !subject) return null;
  const count = host.comments.filter((comment) => comment.subject.key === subject.key).length;
  const about = subject.page ? `page ${subject.page}` : subject.name;
  return (
    <button
      type="button"
      data-testid="comment-start"
      aria-label={count ? `Comment on ${about}, ${count} so far` : `Comment on ${about}`}
      onClick={onClick}
      className={cn(
        "glass-pill press-bounce flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-full text-ui font-medium text-foreground tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring",
        (label || count > 0) && "px-3.5",
        className,
      )}
    >
      <MessageSquarePlusIcon aria-hidden className="size-5" />
      {label}{count ? <span className={label ? "text-muted-foreground" : undefined}>{count}</span> : null}
    </button>
  );
}
