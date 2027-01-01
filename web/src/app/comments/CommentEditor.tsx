import { ArrowUpIcon, Trash2Icon, XIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import { useBackLayer } from "@/app/back-layer";
import { IconAction } from "@/app/ui/IconAction";
import { Notice } from "@/app/ui/Notice";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";

/**
 * The words of one comment. Every place that takes one uses this: under a
 * picture, a running page or a model, beside a cell, under a document, and for
 * a comment opened again from the draft.
 */
export function CommentEditor({ note: saved = "", placeholder = "What should change here?", onSave, onSend, onCancel, onRemove }: {
  /** The words of a comment being changed; none for a new one. */
  note?: string;
  placeholder?: string;
  /** Resolves to a problem, which stays here with the words, or null. */
  onSave: (note: string) => Promise<string | null>;
  /** Keeps it and sends the message at once, where the composer is out of sight. Resolves like `onSave`. */
  onSend?: (note: string) => Promise<string | null>;
  onCancel: () => void;
  /** Offered for a comment that is already in the draft. */
  onRemove?: () => void;
}) {
  const [note, setNote] = useState(saved);
  const [saving, setSaving] = useState<"save" | "send" | null>(null);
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
  const finish = async (how: "save" | "send") => {
    if (!ready) return;
    setSaving(how);
    const refused = await (how === "send" && onSend ? onSend : onSave)(note.trim());
    if (!present.current) return;
    setSaving(null);
    setProblem(refused);
  };
  return (
    // The sheet around it must not take a drag in the words for its own swipe down.
    <div className="space-y-3" data-swipe-ignore data-testid="comment-editor">
      <Textarea
        ref={field}
        value={note}
        rows={2}
        aria-label="Comment"
        placeholder={placeholder}
        data-testid="comment-note"
        className="max-h-32 min-h-16 resize-none"
        onChange={(event) => { setNote(event.target.value); setProblem(null); }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            // Escape while an input method is open belongs to it, and otherwise to these words, not to the viewer around them.
            event.stopPropagation();
            if (!event.nativeEvent.isComposing) onCancel();
          } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            void finish(onSend ? "send" : "save");
          }
        }}
      />
      {problem ? <Notice tone="warning" testId="comment-problem">{problem}</Notice> : null}
      <div className="flex items-center gap-3">
        {/* With Send beside them there is no room for three words. */}
        {onSend ? <IconAction Icon={XIcon} label="Cancel" data-testid="comment-cancel" disabled={!!saving} onClick={onCancel} /> : null}
        {onRemove ? (
          <IconAction Icon={Trash2Icon} label="Remove comment" data-testid="comment-remove" disabled={!!saving} onClick={onRemove} />
        ) : null}
        <span className="flex-1" />
        {onSend ? null : <Button type="button" data-testid="comment-cancel" disabled={!!saving} onClick={onCancel}>Cancel</Button>}
        <Button type="button" variant={onSend ? "secondary" : "primary"} disabled={!ready} aria-busy={saving === "save"} data-testid="comment-save" onClick={() => void finish("save")}>
          {onRemove ? "Save" : "Add"}
        </Button>
        {onSend ? (
          <Button type="button" variant="primary" size="icon" disabled={!ready} aria-label="Send to chat" aria-busy={saving === "send"} data-testid="comment-send-now" onClick={() => void finish("send")}>
            {saving === "send" ? <Spinner size={20} label={null} /> : <ArrowUpIcon aria-hidden strokeWidth={2.25} />}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
