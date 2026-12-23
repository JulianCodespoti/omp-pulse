import { Trash2Icon } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import { useBackLayer } from "@/app/back-layer";
import { Notice } from "@/app/ui/Notice";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";

/**
 * The words of one comment. Every place that takes one uses this: under a
 * picture, beside a cell, under a document, and for a comment opened again
 * from the draft.
 */
export function CommentEditor({ note: saved = "", placeholder = "What should change here?", onSave, onCancel, onRemove }: {
  /** The words of a comment being changed; none for a new one. */
  note?: string;
  placeholder?: string;
  /** Resolves to a problem, which stays here with the words, or null. */
  onSave: (note: string) => Promise<string | null>;
  onCancel: () => void;
  /** Offered for a comment that is already in the draft. */
  onRemove?: () => void;
}) {
  const [note, setNote] = useState(saved);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const present = useRef(true);
  // Back takes one step: out of the words, before out of whatever they are about.
  useBackLayer(true, { onBack: onCancel });
  useLayoutEffect(() => {
    present.current = true;
    // Words already written are there to be read first; the keyboard would cover what they are about.
    if (!saved) field.current?.focus({ preventScroll: true });
    return () => { present.current = false; };
  }, []);
  const ready = note.trim() !== "" && !saving;
  const save = async () => {
    if (!ready) return;
    setSaving(true);
    const refused = await onSave(note.trim());
    if (!present.current) return;
    setSaving(false);
    setProblem(refused);
  };
  return (
    // The sheet around it must not take a drag in the words for its own swipe down.
    <div className="space-y-2" data-swipe-ignore data-testid="comment-editor">
      <Textarea
        ref={field}
        value={note}
        rows={2}
        aria-label="Comment"
        placeholder={placeholder}
        data-testid="comment-note"
        className="max-h-32 min-h-16 resize-none bg-background"
        onChange={(event) => { setNote(event.target.value); setProblem(null); }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            // Escape while an input method is open belongs to it, and otherwise to these words, not to the viewer around them.
            event.stopPropagation();
            if (!event.nativeEvent.isComposing) onCancel();
          } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            void save();
          }
        }}
      />
      {problem ? <Notice tone="warning" testId="comment-problem">{problem}</Notice> : null}
      <div className="flex items-center gap-2">
        {onRemove ? (
          <Button type="button" variant="ghost" size="icon" aria-label="Remove comment" data-testid="comment-remove" disabled={saving} onClick={onRemove}>
            <Trash2Icon aria-hidden />
          </Button>
        ) : null}
        <Button type="button" variant="ghost" className="ml-auto" data-testid="comment-cancel" disabled={saving} onClick={onCancel}>Cancel</Button>
        <Button type="button" variant="primary" disabled={!ready} aria-busy={saving} data-testid="comment-save" onClick={() => void save()}>
          {saving ? "Saving…" : onRemove ? "Save" : "Add comment"}
        </Button>
      </div>
    </div>
  );
}
