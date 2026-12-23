import { ChevronRightIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { commentWhere, type ResultComment } from "../../domain/result-comment";
import type { DraftAttachment } from "../../runtime/offline-queue";
import { CommentEditor } from "../comments/CommentEditor";
import type { CommentHost } from "../comments/comment-host";
import { BottomSheet } from "../ui/Sheet";

/**
 * The comments waiting in this message, each with the picture it is marked
 * on. A tap opens one to read or change; the text they become is written out
 * only for the agent.
 */
export function CommentRows({ comments, images, onSave, onRemove }: {
  comments: readonly ResultComment[];
  images: readonly DraftAttachment[];
  onSave: CommentHost["save"];
  onRemove: CommentHost["remove"];
}) {
  const [opened, setOpened] = useState<number | null>(null);
  const comment = comments.find((item) => item.number === opened);
  const pictureOf = ({ picture }: ResultComment) => (picture === undefined ? undefined : images.find((image) => image.recoveryId === picture)?.previewUrl);
  // The sheet leaves with an animation; it keeps what it showed until then.
  const [shown, setShown] = useState(comment);
  if (comment && comment !== shown) setShown(comment);
  const marked = shown && pictureOf(shown);
  return (
    <>
      {comments.length ? (
        <div className="px-3 pt-3">
          {/* Three rows and half of the next, so a longer list is seen to go on. */}
          <ul aria-label={`${comments.length} ${comments.length === 1 ? "comment" : "comments"}`} data-testid="comment-list"
            className="flex max-h-46 min-w-0 list-none flex-col gap-1 overflow-y-auto overscroll-contain">
            {comments.map((item) => {
              const picture = pictureOf(item);
              return (
                <li key={item.number} data-testid="comment-row" className="flex min-w-0 shrink-0 items-center rounded-xl bg-surface-2">
                  <button
                    type="button"
                    aria-label={`Comment ${item.number} on ${commentWhere(item)}: ${item.note}`}
                    data-testid="comment-open"
                    onClick={() => setOpened(item.number)}
                    className="flex min-h-12 min-w-0 flex-1 items-center gap-2.5 rounded-l-xl py-1.5 pl-2 text-left outline-none active:bg-surface-3 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <span className="relative flex size-9 shrink-0 items-center justify-center">
                      {picture ? <img src={picture} alt="" className="size-9 rounded-md bg-surface-3 object-cover" /> : null}
                      <span className={picture
                        ? "absolute -right-1 -top-1 flex size-4.5 items-center justify-center rounded-full bg-red-600 text-micro leading-none font-semibold text-white tabular-nums ring-2 ring-surface-2"
                        : "flex size-6 items-center justify-center rounded-full bg-red-600 text-micro leading-none font-semibold text-white tabular-nums"}>
                        {item.number}
                      </span>
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-ui">{item.note}</span>
                      <span className="block truncate text-meta text-muted-foreground">{commentWhere(item)}</span>
                    </span>
                    <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-tertiary" />
                  </button>
                  <button
                    type="button"
                    aria-label={`Remove comment ${item.number}`}
                    data-testid="comment-row-remove"
                    // Keeps the keyboard up when the message itself is being written.
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => onRemove(item.number)}
                    className="flex size-11 shrink-0 items-center justify-center rounded-r-xl text-muted-foreground outline-none active:bg-surface-3 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <XIcon aria-hidden className="size-5" />
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
      <BottomSheet
        open={!!comment}
        onOpenChange={(open) => { if (!open) setOpened(null); }}
        title={shown ? `Comment ${shown.number}` : "Comment"}
        description={shown && commentWhere(shown)}
        testId="comment-sheet"
      >
        {shown ? (
          <div className="space-y-3 pb-1">
            {marked ? <img src={marked} alt={`${commentWhere(shown)}, with the spot marked ${shown.number}`} className="mx-auto max-h-[40dvh] max-w-full rounded-lg border border-hairline object-contain" /> : null}
            {comment ? (
              <CommentEditor
                key={comment.number}
                note={comment.note}
                onCancel={() => setOpened(null)}
                onRemove={() => { setOpened(null); onRemove(comment.number); }}
                onSave={async (note) => {
                  const problem = await onSave({ ...comment, note });
                  if (!problem) setOpened(null);
                  return problem;
                }}
              />
            ) : null}
          </div>
        ) : null}
      </BottomSheet>
    </>
  );
}
