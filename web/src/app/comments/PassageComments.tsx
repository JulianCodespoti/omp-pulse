import { useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { useBackLayer } from "@/app/back-layer";
import { Button } from "@/components/ui/button";
import { haptic } from "@/platform/haptic";
import { CommentEditor } from "./CommentEditor";
import { CommentPill } from "./CommentPill";
import { FileSubject, useCommentHost } from "./comment-host";

/** What a tap can mean in a document: the smallest of these around it. */
const PASSAGE = "p, li, h1, h2, h3, h4, h5, h6, pre, blockquote";

/**
 * Commenting on a document that is drawn as text: the paragraph a tap lands
 * on. While it is on, a tap opens no link. The paragraph is quoted to the
 * agent, which finds it in the file by its words: a document drawn for a phone
 * has no page or line the file knows.
 */
export function PassageComments({ children }: { children: ReactNode }) {
  const subject = useContext(FileSubject);
  const host = useCommentHost(subject?.session);
  const root = useRef<HTMLDivElement>(null);
  const [on, setOn] = useState(false);
  const [passage, setPassage] = useState<{ element: Element; text: string } | null>(null);
  const active = on && host !== null && subject !== null;
  useBackLayer(active, { onBack: () => setOn(false) });
  useLayoutEffect(() => {
    const element = active ? passage?.element : undefined;
    element?.setAttribute("data-passage", "");
    return () => element?.removeAttribute("data-passage");
  }, [active, passage]);
  const comments = host && subject ? host.comments.flatMap(({ number, note, subject: { key }, place }) => (
    key === subject.key && place.kind === "passage" ? [{ number, note, text: place.text }] : []
  )) : [];
  const comment = passage ? comments.find(({ text }) => text === passage.text) : undefined;
  return (
    <div>
      <div
        ref={root}
        className="[&_[data-passage]]:rounded-sm [&_[data-passage]]:bg-primary/15 [&_[data-passage]]:outline-4 [&_[data-passage]]:outline-primary/15"
        onClickCapture={active ? (event) => {
          // A picture opened from this document is drawn elsewhere on the page, but its taps still pass through here.
          if (!(event.target instanceof Element) || !root.current?.contains(event.target)) return;
          // In a table the whole row: one cell's “312” could be anywhere in the file.
          const row = event.target.closest("tr");
          const element = row ?? event.target.closest(PASSAGE);
          const text = element && root.current.contains(element)
            ? Array.from(row ? row.children : [element], (part) => part.textContent.replace(/\s+/g, " ").trim()).filter(Boolean).join(" | ")
            : "";
          // A picture on its own line: let it open, it is commented on there.
          if (!element || !text) return;
          event.preventDefault();
          event.stopPropagation();
          haptic("selection");
          setPassage({ element, text });
        } : undefined}
      >
        {children}
      </div>
      {active ? (
        <div data-testid="comment-panel" className="sticky bottom-2 z-raised mt-3 rounded-xl bg-surface-1 p-3 shadow-[var(--shadow-float)]">
          {passage ? (
            <CommentEditor
              // Another paragraph takes the words along, unless it has some of its own.
              key={comment?.number ?? "new"}
              note={comment?.note}
              onCancel={() => setPassage(null)}
              onRemove={comment && (() => { host.remove(comment.number); setPassage(null); })}
              onSave={async (note) => {
                const problem = await host.save({ number: comment?.number, subject, note, place: { kind: "passage", text: passage.text } });
                if (!problem) { haptic("success"); setPassage(null); }
                return problem;
              }}
            />
          ) : (
            <div className="flex min-h-11 items-center gap-3 pl-1">
              <p className="min-w-0 flex-1 text-ui text-muted-foreground" aria-live="polite">
                {comments.length ? `${comments.length} ${comments.length === 1 ? "comment" : "comments"} here. Tap another paragraph.` : "Tap the paragraph you mean."}
              </p>
              <Button type="button" variant="secondary" data-testid="comment-done" onClick={() => setOn(false)}>Done</Button>
            </div>
          )}
        </div>
      ) : (
        <div className="pointer-events-none sticky bottom-2 z-raised mt-3 flex justify-end">
          <CommentPill subject={subject} label="Comment" className="pointer-events-auto" onClick={() => { setPassage(null); setOn(true); }} />
        </div>
      )}
    </div>
  );
}
