import { MessageSquareQuoteIcon } from "lucide-react";
import { useContext, useEffect, useState, type RefObject } from "react";
import { useTranscriptViewport } from "@/components/ai-elements/transcript-viewport";
import { TranscriptActionsContext } from "../parts/TurnNotices";

// Native selection still owns the handles, Copy and the system menu. Accept
// both a dragged range and Select text from a reply's action menu. Never take
// a selection spanning two messages or one made in a sheet above the chat.
function selectedText(root: HTMLElement | null, code: boolean): Selection | null {
  const selection = window.getSelection();
  if (!root || !selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const common = selection.getRangeAt(0).commonAncestorContainer;
  if (code) return root.contains(common) ? selection : null;
  const box = (common instanceof Element ? common : common.parentElement)?.closest(".is-assistant [data-message-box]");
  if (!box || !root.contains(box)) return null;
  const range = selection.getRangeAt(0);
  return Array.from(box.querySelectorAll('[data-testid="reply-text"]')).some(node => range.intersectsNode(node)) ? selection : null;
}

/** The action floats outside the scroll content so dragging a selection handle
 * never changes scrollHeight or displaces the words under the finger. */
export function QuoteSelection() {
  const { scrollRef } = useTranscriptViewport();
  return <QuoteAction root={scrollRef} source="reply" />;
}

export function QuoteAction({ root, source, onQuoted }: {
  root: RefObject<HTMLElement | null>;
  source: "reply" | "code";
  onQuoted?: () => void;
}) {
  const quote = useContext(TranscriptActionsContext)?.quote;
  const code = source === "code";
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!quote) return;
    const update = () => setVisible(!!selectedText(root.current, code));
    update();
    document.addEventListener("selectionchange", update);
    return () => document.removeEventListener("selectionchange", update);
  }, [root, quote, code]);
  if (!visible || !quote) return null;
  return (
    <div className={`pointer-events-none absolute inset-x-0 z-raised flex justify-center ${code ? "bottom-[max(1rem,env(safe-area-inset-bottom))]" : "bottom-[calc(var(--composer-height,7rem)+0.75rem)]"}`}>
      <button
        type="button"
        data-testid="quote-selection"
        className="glass-pill pointer-events-auto flex min-h-11 items-center gap-2 rounded-full px-4 text-ui font-medium text-foreground outline-none press-bounce focus-visible:ring-2 focus-visible:ring-ring motion-safe:animate-[status-in_150ms_ease-out]"
        onMouseDown={event => event.preventDefault()}
        onClick={() => {
          // Read at tap time, not on every movement of the selection handles.
          const selection = selectedText(root.current, code);
          if (!selection) { setVisible(false); return; }
          if (quote(selection.toString(), "reply")) {
            setVisible(false);
            onQuoted?.();
          }
        }}
      >
        <MessageSquareQuoteIcon aria-hidden className="size-4" />
        Ask omp
      </button>
    </div>
  );
}
